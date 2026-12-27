export type TaskStatus =
  | "planning"
  | "running"
  | "waiting_for_approval"
  | "awaiting_decision"
  | "paused"
  | "resuming"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled";

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "partial",
  "failed",
  "cancelled",
]);

export type DiscoveryDecisionAction =
  | "continue_searching"
  | "process_discovered"
  | "finish_with_current";

export interface PendingUserDecision {
  id: string;
  reason: "multiple_results_discovered" | "repeated_action_guard";
  title: string;
  message: string;
  discovered_count: number;
  pending_count: number;
  processed_count: number;
  verified_count: number;
  candidate_preview: Array<{
    id: string;
    name: string;
    url: string;
    status: ResearchCandidateStatus;
  }>;
  created_at: string;
}

export type ActionType = "readonly" | "write" | "consequential";

export type StepStatus =
  | "pending"
  | "running"
  | "paused"
  | "approved"
  | "rejected"
  | "done"
  | "error"
  | "recovered"
  | "cancelled";

export interface PlanItem {
  id: string;
  label: string;
  status: "pending" | "in_progress" | "completed" | "skipped" | "failed";
}

export interface StepRecord {
  step_index: number;
  action_type: ActionType;
  tool_name?: string;
  description: string;
  reason?: string | null;
  status: StepStatus;
  url?: string | null;
  screenshot_path: string | null;
  timestamp: string;
  duration_ms: number | null;
  error?: string | null;
  observation_summary?: string | null;
  screenshot_base64?: string | null;
}

export interface ApprovalRecord {
  id: string;
  task_id: string;
  owner_id: string;
  step_index: number;
  tool_name: string;
  action_type: ActionType;
  target_url: string;
  description: string;
  details: Record<string, unknown>;
  rationale: string;
  status: "pending" | "approved" | "rejected";
  reason: string | null;
  screenshot_path: string | null;
  created_at: string;
  decided_at: string | null;
  wait_ms: number | null;
}

export interface ReportFileRecord {
  id: string;
  task_id: string;
  owner_id: string;
  format: "csv" | "xlsx" | "json";
  filename: string;
  source_url: string | null;
  record_count: number;
  size_bytes: number;
  created_at: string;
  download_count: number;
  last_downloaded_at: string | null;
  report_data_json?: string | null;
}

export type DownloadFileCategory =
  | "image"
  | "pdf"
  | "document"
  | "spreadsheet"
  | "report"
  | "archive"
  | "other";

export type DuplicatePolicy = "rename" | "overwrite" | "skip";

export type DownloadStatus =
  | "pending_approval"
  | "downloading"
  | "ready"
  | "transferring"
  | "completed"
  | "skipped"
  | "failed"
  | "rejected";

export interface DownloadRecord {
  id: string;
  owner_id: string;
  task_id: string | null;
  report_id: string | null;
  source_url: string | null;
  filename: string;
  safe_filename: string;
  mime_type: string;
  file_category: DownloadFileCategory;
  size_bytes: number;
  bytes_downloaded: number;
  progress: number;
  status: DownloadStatus;
  approval_id: string | null;
  duplicate_policy: DuplicatePolicy;
  destination_folder: string;
  local_path: string | null;
  stored_path: string | null;
  sha256: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export type ResearchMode = "single_item" | "multi_item" | "general";

export type RecordVerificationStatus = "verified" | "partial" | "unverified" | "unavailable";

export type ResearchCandidateStatus =
  | "discovered"
  | "inspected"
  | "verified"
  | "unavailable"
  | "skipped";

export interface ResearchCandidate {
  id: string;
  name: string;
  url: string;
  status: ResearchCandidateStatus;
  note?: string | null;
  discovered_at: string;
  updated_at: string;
}

export interface ResearchStats {
  discovered: number;
  inspected: number;
  verified: number;
  unavailable: number;
  skipped: number;
  total_saved: number;
  pages_visited: number;
}

export interface AdditionalInstructionItem {
  id: string;
  text: string;
  created_at: string;
}

export interface TaskRecord {
  id: string;
  owner_id: string;
  short_title?: string | null;
  instruction: string;
  additional_instructions?: AdditionalInstructionItem[];
  target_url: string | null;
  objective: string | null;
  status: TaskStatus;
  plan: PlanItem[];
  current_step_index: number;
  current_url: string | null;
  session_id: string | null;
  max_steps: number;
  manual_takeover: boolean;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  elapsed_ms: number | null;
  task_timeout_ms?: number;
  approval_wait_ms: number;
  model_name: string | null;
  extracted_records: Array<Record<string, unknown>>;
  report_json: string | null;
  report_ids: string[];
  error_stage: string | null;
  error_message: string | null;
  logs: string[];
  research_mode?: ResearchMode;
  requested_fields?: string[];
  research_stats?: ResearchStats;
  research_candidates?: ResearchCandidate[];
  pending_decision?: PendingUserDecision | null;
  verification: {
    passed: boolean;
    checks?: Record<string, boolean>;
    details?: Record<string, unknown>;
    summary?: string;
    evidence?: string[];
  } | null;
}

export interface TaskDetail extends TaskRecord {
  steps: StepRecord[];
  approvals: ApprovalRecord[];
  reports: ReportFileRecord[];
}

export interface ApprovalDecisionPayload {
  decision: "approve" | "reject";
  reason?: string | null;
}

export interface BrowserTabInfo {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserSessionInfo {
  id: string;
  task_id: string | null;
  owner_id: string;
  status: "active" | "paused" | "manual_takeover" | "closed" | "expired";
  browser_version: string | null;
  current_url: string | null;
  page_title: string | null;
  tabs: BrowserTabInfo[];
  created_at: string;
  last_activity_at: string;
  expires_at: string;
}

export interface IntegrationConfig {
  id: string;
  owner_id: string;
  name: string;
  base_url: string;
  description: string;
  auth_type: "none" | "form_login" | "header_token" | "manual_session";
  auth_notes: string;
  status: "configured" | "unverified" | "reachable" | "unreachable";
  last_checked_at: string | null;
  created_at: string;
}

export interface UserSettings {
  owner_id: string;
  model_name: string;
  max_steps: number;
  step_timeout_ms: number;
  task_timeout_ms: number;
  max_concurrent_sessions: number;
  capture_screenshots: boolean;
  block_private_networks: boolean;
  require_approval_for_writes: boolean;
  retention_days: number;
  updated_at: string;
}

export interface UserRecord {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  password_salt: string;
  email_verified: boolean;
  created_at: string;
  updated_at?: string;
}

export interface PublicUser {
  id: string;
  email: string;
  display_name: string;
  email_verified: boolean;
  created_at: string;
}

export interface PasswordResetRecord {
  id: string;
  user_id: string;
  token_hash: string;
  reset_code: string;
  expires_at: string;
  used: boolean;
  created_at: string;
}

export interface EmailVerificationRecord {
  id: string;
  user_id: string;
  token_hash: string;
  verification_code: string;
  expires_at: string;
  verified: boolean;
  created_at: string;
}

export interface SessionTokenRecord {
  token_hash: string;
  user_id: string;
  created_at: string;
  expires_at: string;
}

export interface CrmRecord {
  Name: string;
  Email: string;
  Enquiry: string;
  Status?: string;
  Timestamp: string;
}

export interface ApiCallTiming {
  call: number;
  duration_ms: number;
  model_version: string | null;
  ok: boolean;
  error?: string;
}

export interface TaskTimings {
  agent_init_ms: number;
  browser_start_ms: number;
  agent_loop_ms: number;
  approval_wait_ms: number;
  verification_ms: number;
  report_gen_ms: number;
  total_ms: number;
  execution_ms: number;
  model_calls: number;
  avg_api_call_ms: number | null;
  api_calls: ApiCallTiming[];
  retries: number;
}

export interface TaskReport {
  task_id: string;
  instruction: string;
  objective: string | null;
  target_url: string | null;
  status: TaskStatus;
  model: string;
  summary: string;
  records: Array<Record<string, unknown>>;
  actions_performed: Array<{
    step_index: number;
    action_type: ActionType;
    tool_name?: string;
    description: string;
    status: StepStatus;
    duration_ms: number | null;
    url?: string | null;
  }>;
  approval_decisions: Array<{
    step_index: number;
    action_type: ActionType;
    description: string;
    decision: string;
    reason: string | null;
    wait_ms: number | null;
    decided_at: string | null;
  }>;
  steps: StepRecord[];
  screenshots: string[];
  errors: string[];
  verification: {
    passed: boolean;
    checks?: Record<string, boolean>;
    details?: Record<string, unknown>;
    summary?: string;
    evidence?: string[];
  };
  timings: TaskTimings;
  research_summary?: {
    mode: ResearchMode;
    requested_fields: string[];
    stats: ResearchStats;
    pages_visited: string[];
    candidates: ResearchCandidate[];
    report_requested: boolean;
    limitations?: string[];
  };
  metadata: Record<string, unknown>;
}
