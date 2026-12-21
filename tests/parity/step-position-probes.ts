import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Registry for `step-position-parity.test.ts`: for EVERY step field of the
 * schema, probes that show what the field does. Each probe runs as a top-level step, a sub-step and a
 * sub-sub-step; the test asserts every consumer sees the same change.
 *
 * Adding a step field? Add an entry here. Write at least one probe that a
 * consumer can see (a manual line, a run-plan line, a validate finding):
 * a probe that changes nothing fails. Where the field can be WRONG
 * (an unknown name, a bad value), add a probe for that too: a check that
 * runs only on top-level steps is exactly the bug this catches.
 */

export interface ParityProbe {
  title: string;
  /** Fields of the step `Subject` (name/type/instruction default in). */
  subject: Record<string, unknown>;
  /** Fields of `Subject` in the run WITHOUT the probe (default: none). */
  baseline?: Record<string, unknown>;
  /**
   * `subject` is the whole entry (e.g. a `uses:` entry), not `Subject`'s
   * fields. Without the field there is no subject at all: give it a
   * `before` sibling so the level is never empty.
   */
  replace?: boolean;
  /** Siblings before / after the subject, at the same level. */
  before?: Record<string, unknown>[];
  after?: Record<string, unknown>[];
  /** Top-level operation keys merged in (groups, variables, sessions…). */
  operation?: Record<string, unknown>;
  /** Extra files, relative to the operation file. */
  files?: Record<string, string>;
  /** Inherited probes: the fields set on the parent (or on the sub-step). */
  inheritable?: Record<string, unknown>;
  /** Inherited probes: what to compare (default run plan + manual --env). */
  views?: string[];
  /**
   * Consumers that draw the field differently below the top level, and
   * why. The field must still show there; only the lines may differ.
   */
  layout?: { consumers: string[]; why: string };
  /**
   * A known gap, still open: the probe runs and is reported as TODO in
   * every run instead of failing. Say what is undecided.
   */
  todo?: string;
}

export type ParityEntry =
  | {
      probes: ParityProbe[];
      /**
       * Probes for a field a sub-step INHERITS from its parent: set on the
       * parent, the sub-step must come out as if it were set on it.
       */
      inherited?: ParityProbe[];
    }
  | {
      /**
       * The field only means something on a top-level step. Below it,
       * `validate` must report it (a finding naming 'field'): never
       * silently ignore a field the schema accepts there.
       */
      topLevelOnly: string;
      probes: ParityProbe[];
    };

const schema = JSON.parse(
  readFileSync(
    join(process.cwd(), 'src/schemas/operation.schema.json'),
    'utf8',
  ),
);
/** Every field a step accepts (the step object is `steps.items.oneOf[1]`). */
export const STEP_SCHEMA_FIELDS: string[] = Object.keys(
  schema.properties.steps.items.oneOf[1].properties,
);

const before = (extra: Record<string, unknown> = {}) => [
  { name: 'Before', type: 'manual', command: 'echo before', ...extra },
];

export const PARITY_FIELDS: Record<string, ParityEntry> = {
  name: {
    probes: [
      {
        title: 'a name is shown',
        subject: { name: 'Restart the cache' },
        baseline: { name: 'Subject' },
      },
    ],
  },
  type: {
    probes: [{ title: 'type: approval', subject: { type: 'approval' } }],
  },
  id: {
    probes: [
      {
        title: 'an id is unique among the steps',
        before: before({ id: 'restart' }),
        subject: { id: 'restart' },
      },
      {
        title: 'a later step names it in needs',
        subject: { id: 'cache' },
        after: [{ name: 'After', type: 'manual', needs: ['cache'] }],
        baseline: {},
      },
    ],
  },
  description: {
    probes: [{ title: 'shown', subject: { description: 'Drains first.' } }],
  },
  instruction: {
    probes: [
      {
        title: 'shown',
        subject: { instruction: 'Drain ${APP} first.' },
        baseline: { instruction: 'Do the thing.' },
      },
    ],
  },
  command: {
    probes: [
      { title: 'shown and resolved', subject: { command: 'echo ${APP}' } },
      {
        title: 'an undefined variable is reported',
        subject: { command: 'echo ${NOT_DEFINED}' },
      },
      {
        title: 'a hard-coded environment name is reported (--strict)',
        subject: { command: 'kubectl get pods -n prod' },
        baseline: { command: 'kubectl get pods -n web' },
      },
    ],
  },
  script: {
    probes: [
      {
        title: 'embedded in the manual, run as bash',
        subject: { script: './restart.sh' },
        files: { 'restart.sh': '#!/bin/sh\necho restarted\n' },
      },
    ],
  },
  timeout: {
    probes: [{ title: 'a timeout', subject: { timeout: 30 } }],
  },
  estimated_duration: {
    probes: [{ title: 'shown', subject: { estimated_duration: 15 } }],
  },
  evidence: {
    probes: [
      {
        title: 'required with types',
        subject: { evidence: { required: true, types: ['screenshot'] } },
      },
      {
        title: 'required without types is reported',
        subject: { evidence: { required: true } },
      },
    ],
  },
  expect: {
    probes: [
      {
        title: 'shown',
        subject: { command: 'echo ready', expect: { contains: 'ready' } },
        baseline: { command: 'echo ready' },
      },
      {
        title: 'a bad regex is reported',
        subject: { command: 'echo ready', expect: { matches: '(' } },
        baseline: { command: 'echo ready' },
      },
    ],
  },
  verify: {
    probes: [
      {
        title: 'the deprecated shorthand becomes expect',
        subject: { command: 'echo ready', verify: 'ready' },
        baseline: { command: 'echo ready' },
      },
    ],
  },
  confirm: {
    probes: [
      { title: 'shown', subject: { confirm: 'The dashboard is green.' } },
    ],
  },
  options: {
    probes: [
      {
        title: 'substitute_vars: false keeps ${VAR}',
        subject: {
          command: 'echo ${APP}',
          options: { substitute_vars: false },
        },
        baseline: { command: 'echo ${APP}' },
      },
    ],
  },
  session: {
    probes: [
      {
        title: 'a declared session',
        subject: { command: 'echo hi', session: 'app' },
        baseline: { command: 'echo hi' },
        operation: { sessions: { app: {} } },
      },
    ],
    inherited: [
      {
        title: 'a sub-step runs in its parent session',
        inheritable: { session: 'app' },
        subject: { command: 'echo hi' },
        operation: { sessions: { app: {} } },
      },
    ],
  },
  pic: {
    probes: [{ title: 'shown', subject: { pic: 'alice' } }],
  },
  reviewer: {
    probes: [
      {
        title: 'shown',
        subject: { pic: 'alice', reviewer: 'bob' },
        baseline: { pic: 'alice' },
      },
    ],
  },
  ask_if: {
    probes: [
      {
        title: 'asked before the step',
        subject: { ask_if: 'Is the queue empty?' },
      },
    ],
  },
  if: {
    probes: [
      { title: 'a condition', subject: { if: "env == 'staging'" } },
      { title: 'a bad condition is reported', subject: { if: 'env ==' } },
    ],
  },
  when: {
    probes: [
      {
        title: 'left out of this environment',
        subject: { when: ['production'] },
      },
      {
        title: 'an undeclared environment is reported',
        subject: { when: ['prodution'] },
      },
    ],
    inherited: [
      {
        // The manual folds a left-out parent into one "(not in staging)"
        // line, so only the run is compared.
        title: 'a sub-step of a production-only step is left out',
        inheritable: { when: ['production'] },
        subject: {},
        views: ['run plan'],
      },
    ],
  },
  variables: {
    probes: [
      {
        title: 'step variables resolve the command',
        subject: { command: 'echo ${TARGET}', variables: { TARGET: 'cache' } },
        baseline: { command: 'echo ${TARGET}' },
      },
      {
        title: 'a variable shadowing a built-in is reported',
        subject: { variables: { CURRENT_DATE: 'x' } },
      },
      {
        title: 'a chain to an undefined name is reported',
        subject: { variables: { CHAIN: '${MISSING}' } },
      },
    ],
    inherited: [
      {
        title: "a sub-step's command resolves its parent's variables",
        inheritable: { variables: { TARGET: 'cache' } },
        subject: { command: 'echo ${TARGET}' },
        todo: "undecided: lint and a rollback entry (its owner's variables) resolve a parent's `variables:`, the manuals and the run do not",
      },
    ],
  },
  needs: {
    probes: [
      {
        title: 'an earlier step is walked first',
        before: before(),
        subject: { needs: ['Before'] },
      },
      {
        title: 'a name that matches no step is an error',
        before: before(),
        subject: { needs: ['does-not-exist'] },
      },
      {
        title: 'a later step is an error',
        subject: { needs: ['After'] },
        after: [{ name: 'After', type: 'manual' }],
      },
      {
        title: 'from a uses: file, the file’s own step',
        replace: true,
        before: before(),
        subject: { uses: './fragment.yaml' },
        files: {
          'fragment.yaml':
            '- name: alpha\n  type: manual\n  command: echo alpha\n- name: beta\n  type: manual\n  needs: [alpha]\n  command: echo beta\n',
        },
      },
    ],
  },
  capture: {
    probes: [
      {
        title: 'a captured name is defined for later steps',
        subject: {
          command: 'echo v1',
          capture: { VERSION: { pattern: '(v\\d+)' } },
        },
        baseline: { command: 'echo v1' },
        after: [{ name: 'After', type: 'manual', command: 'echo ${VERSION}' }],
      },
    ],
  },
  rollback: {
    probes: [
      {
        title: 'a rollback entry is shown',
        subject: { rollback: [{ command: 'echo undo' }] },
        layout: {
          consumers: [
            'ADF --env',
            'manual (multi-env, --gantt)',
            'manual (multi-env, --resolve-vars)',
          ],
          why: "a top-level step's rollback is drawn in Rollback Procedures, a sub-step's inline in its row (manuals.md)",
        },
      },
      {
        title: 'an empty rollback entry is reported',
        subject: { rollback: [{ name: 'empty', type: 'manual' }] },
      },
    ],
  },
  approval: {
    probes: [
      {
        title: 'an approval in an emergency operation is reported',
        subject: { type: 'approval', approval: { required: true } },
        baseline: { type: 'approval' },
        operation: { emergency: true, category: 'emergency' },
      },
    ],
  },
  sub_steps: {
    probes: [
      {
        title: 'children are listed under it',
        subject: {
          sub_steps: [{ name: 'Child', type: 'manual', command: 'echo child' }],
        },
      },
    ],
  },
  foreach: {
    probes: [
      {
        title: 'one step per item',
        subject: {
          name: 'Restart ${SVC}',
          command: 'echo ${SVC}',
          foreach: { var: 'SVC', values: ['web', 'api'] },
        },
        baseline: { name: 'Restart ${SVC}', command: 'echo ${SVC}' },
      },
    ],
  },
  uses: {
    probes: [
      {
        title: 'the file’s steps are expanded here',
        replace: true,
        before: before(),
        subject: { uses: './fragment.yaml' },
        files: {
          'fragment.yaml':
            '- name: From the file\n  type: manual\n  command: echo file\n',
        },
      },
    ],
  },
  with: {
    probes: [
      {
        title: 'fills the file’s placeholders',
        replace: true,
        before: before(),
        subject: { uses: './fragment.yaml', with: { SVC: 'cache' } },
        files: {
          'fragment.yaml':
            '- name: Restart ${SVC}\n  type: manual\n  command: echo ${SVC}\n',
        },
      },
    ],
  },
  variants: {
    probes: [
      {
        title: 'the environment’s command replaces the base one',
        subject: {
          command: 'echo base',
          variants: { staging: { command: 'echo staging' } },
        },
        baseline: { command: 'echo base' },
      },
    ],
  },
  groups: {
    probes: [
      {
        title: 'an undeclared group is reported',
        subject: { groups: ['blue'] },
        operation: { groups: [{ name: 'green' }] },
      },
    ],
  },
  phase: {
    topLevelOnly:
      'phase groups the top-level steps; a sub-step runs in the phase of its top-level step',
    probes: [{ title: 'a phase', subject: { phase: 'postflight' } }],
  },
  section_heading: {
    probes: [
      { title: 'rendered as a heading', subject: { section_heading: true } },
    ],
  },
  timeline: {
    probes: [
      { title: 'a duration', subject: { timeline: { duration: '30m' } } },
    ],
  },
  ticket: {
    probes: [{ title: 'shown', subject: { ticket: 'OPS-0000' } }],
  },
  continue_on_error: {
    probes: [
      { title: 'shown by generate docs', subject: { continue_on_error: true } },
    ],
  },
  env: {
    probes: [
      { title: 'deprecated: reported as unused', subject: { env: { A: 'b' } } },
    ],
  },
  retry: {
    probes: [
      {
        title: 'deprecated: reported as unused',
        subject: { retry: { attempts: 3 } },
      },
    ],
  },
  manual_override: {
    probes: [
      {
        title: 'deprecated: reported as unused',
        subject: { manual_override: true },
      },
    ],
  },
  manual_instructions: {
    probes: [
      {
        title: 'deprecated: reported as unused',
        subject: { manual_instructions: 'x' },
      },
    ],
  },
};
