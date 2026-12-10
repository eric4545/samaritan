import type { ApprovalRecord, EvidenceItem, RetryRecord } from './evidence';
import type { ExecutionMode, SessionStatus } from './operation';
import type { StepRecord } from './step-record';

export interface SessionCheckpoint {
  step_index: number;
  confluence_page_id: string;
  version_number: number;
  timestamp: Date;
  state_snapshot: string; // JSON serialized session state
}

export interface OperationSession {
  id: string;
  operation_id: string;
  operation_file?: string; // Absolute path to the operation YAML — required for cross-process resume
  environment: string;
  group?: string; // Operation group this run was started for (`--group`) — re-applied on resume
  status: SessionStatus;
  current_step_index: number;
  current_step_label?: string; // The manual's number of that step (`1.2.1`), for `sessions`
  started_at: Date;
  updated_at: Date;
  participants: string[];
  evidence: EvidenceItem[];
  retry_history: RetryRecord[];
  approvals: ApprovalRecord[];
  checkpoints: SessionCheckpoint[];
  mode: ExecutionMode;
  variables?: Record<string, any>; // Runtime variable overrides
  operator?: string; // Primary operator running the session
  completion_percentage?: number; // Calculated progress
  step_log?: StepRecord[]; // Structured per-step record derived from the JSONL event log
  attach_target?: string; // Sidecar tmux pane attached via --attach / [t] — re-attached on resume
  attach_targets?: Record<string, string>; // Per `session:` name: the pane its steps use (`--attach app=%3`, [t] on such a step)
}
