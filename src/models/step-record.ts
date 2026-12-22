export interface StepCommandRecord {
  session: string;
  command: string;
  output?: string;
  displayed?: boolean;
  /** Enter pressed in the pane by samaritan (`[y]`, after a guarded `[p]`). */
  enterSent?: boolean;
}

export interface VerificationCheck {
  pass: boolean;
  actual?: string;
  expected?: string;
  type?: string;
  /** `lines_match`: the anchored pattern the template (`expected`) compiles to. */
  pattern?: string;
}

/** An operator's decision to accept a failed verification (`o` override). */
export interface VerificationOverride {
  by: string;
  at: string;
  reason?: string;
}

export interface StepVerification {
  /** Final state: the LATEST verify attempt's result. */
  pass: boolean;
  /** The latest attempt's checklist (every check, no short-circuit). */
  checks: VerificationCheck[];
  /** The cleaned output the latest attempt was checked against. */
  output?: string;
  /** How many verify attempts ran (`[v]`, re-verify, `expect.retry` polls). */
  attempts?: number;
  /** How many of those attempts failed. */
  failedAttempts?: number;
  /** Set when the operator overrode a failed verification (`o` + reason). */
  override?: VerificationOverride;
  verifiedBy?: string;
  verifiedAt?: string;
}

export interface StepApproval {
  approver: string;
  approved: boolean;
  rationale?: string;
  timestamp: string;
}

/**
 * A `confirm:` gate the operator asserted was met outside the pane
 * (`confirmed_out_of_band`): the question, who answered `y`, when, and the
 * result they typed. `declined` counts earlier `n` answers.
 */
export interface StepConfirmation {
  prompt: string;
  by?: string;
  at?: string;
  result?: string;
  declined?: number;
}

/**
 * An `ask_if:` condition the operator answered before the step's command was
 * shown: the question, the answer (`true` = it holds, the step ran) and who
 * answered when.
 */
export interface StepConditionAnswer {
  condition: string;
  answer: boolean;
  by?: string;
  at: string;
}

export interface StepEvidenceRef {
  id?: string;
  type: string;
  description?: string;
  content?: string;
  filename?: string;
  path?: string;
}

export interface StepRecord {
  index: number;
  /**
   * The step's number in the manual (`1.2.1`), as the run shows it. Absent in
   * logs written before it was recorded: renderers fall back to `index + 1`.
   */
  label?: string;
  id?: string;
  name: string;
  phase?: string;
  pic?: string;
  reviewer?: string;
  /**
   * Who actually executed this step. Set when merging several operators'
   * partial runs of the same operation (`report merge`) so each step is
   * attributed to the session that ran it; left unset for a single-session run.
   */
  executed_by?: string;
  status: 'completed' | 'failed' | 'skipped' | 'pending';
  started_at?: string;
  ended_at?: string;
  duration_ms?: number;
  // Each command record carries the input (`command`) and its captured
  // `output` — the per-step input/output trail.
  commands: StepCommandRecord[];
  verification?: StepVerification;
  approval?: StepApproval;
  confirmation?: StepConfirmation;
  /** The `ask_if:` answer recorded for this step (latest attempt). */
  condition?: StepConditionAnswer;
  notes: string[];
  evidence: StepEvidenceRef[];
  failedReason?: string;
  /** Why a step was skipped by its `if:` / `ask_if:` (absent for an operator skip). */
  skipReason?: string;
  /**
   * Marked done though the operator confirmed that its command was not run
   * (an un-run paste, or nothing pasted or run in the attached pane).
   */
  doneWithoutRun?: boolean;
}

/**
 * One entry of a rollback. A rollback is walked by the same step loop as the
 * run's steps, so an entry records what a step does (verify, approval,
 * evidence, notes). Logs written before that have only the command fields.
 */
export interface RollbackCommandRecord {
  session: string;
  command: string;
  output?: string;
  /** Rollback entry name (e.g. `↩ Rollback for "Deploy"`). */
  name?: string;
  /** The entry's number in the rollback (`2`, `1.1`), as the run showed it. */
  label?: string;
  /** Its position in the rollback's flat list (events carry it as `index`). */
  index?: number;
  /** A grouping entry (it has sub-steps): a heading, not work. */
  section?: boolean;
  /** `confirm:` gate asserted for this rollback entry (who, with what result). */
  confirmation?: StepConfirmation;
  /** Shown to the operator (operator-driven) rather than sent by samaritan. */
  displayed?: boolean;
  /** Sent to its tmux pane by samaritan (↵ send, spawned session). */
  sent?: boolean;
  /** An instruction-only entry (no command). */
  instruction?: boolean;
  /** Pasted into the attached pane with `[p]` (never with Enter). */
  pasted?: boolean;
  /** Enter pressed in the pane by samaritan (`[y]`, after a guarded `[p]`). */
  enterSent?: boolean;
  /**
   * The operator's answer: ran it (`executed`), `skipped`, `aborted` (the
   * rollback stopped here), or `rejected` (its approval was rejected: the
   * run stopped).
   */
  outcome?: 'executed' | 'skipped' | 'aborted' | 'rejected';
  /** Result of `[v]` against this entry's `expect`, when verified. */
  verified?: boolean;
  /** The `ask_if:` answer for this entry. */
  condition?: StepConditionAnswer;
  /** Skipped because its `if:` / `ask_if:` did not hold: never shown. */
  skipReason?: string;
  /** The latest verify's checklist, as a step records it. */
  verification?: StepVerification;
  /** A `type: approval` entry's decision. */
  approval?: StepApproval;
  notes?: string[];
  evidence?: StepEvidenceRef[];
}

export interface RollbackRecord {
  step: number;
  triggeredBy: string;
  /** `rollback` (step `[r]`), `nearest` (upstream fallback) or `global` (`[g]`). */
  context?: string;
  commands: RollbackCommandRecord[];
  /**
   * `completed` | `partial` | `not_executed` for operator-driven rollbacks;
   * `success` when samaritan sent every command itself (spawn-own tmux).
   */
  status?: string;
  executed?: number;
  skipped?: number;
  total?: number;
  /** Entries skipped because their `if:` / `ask_if:` did not hold. */
  notApplicable?: number;
}
