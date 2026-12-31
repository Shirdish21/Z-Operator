export type TaskStatus =
  | "planning"
  | "running"
  | "waiting_for_approval"
  | "awaiting_decision"
  | "needs_user_action"
  | "paused"
  | "resuming"
  | "completed"
  | "partial"
  | "blocked"
  | "failed"
  | "cancelled";

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "partial",
  "blocked",
  "failed",
  "cancelled",
]);

export type ObstacleKind =
  | "captcha"
  | "login_required"
  | "google_oauth_handoff"
  | "third_party_google_sso"
  | "mfa_otp"
  | "popup_overlay"
  | "dialog_prompt"
  | "payment_confirmation"
  | "permission_request"
  | "website_error"
  | "bot_protection"
  | "missing_element"
  | "download_failed"
  | "navigation_interrupted"
  | "unexpected_page_state";

export type InterventionAction =
  | "take_over_browser"
  | "continue_automatically"
  | "retry"
  | "finish_partial"
  | "stop_task";

export type GoalCategory =
  | "download"
  | "extraction"
  | "form_submission"
  | "report_generation"
  | "website_operation"
  | "navigation_research";

export interface PendingIntervention {
  id: string;
  obstacle_kind: ObstacleKind;
  title: string;
  explanation: string;
  unfinished_action: string;
  completed_summary: string[];
  remaining_summary: string[];
  target_url: string | null;
  screenshot_path: string | null;
  available_actions: InterventionAction[];
  recommended_action: InterventionAction;
  can_finish_partial: boolean;
  created_at: string;
}

export type AuthHandoffKind =
  | "workspace_oauth"
  | "third_party_google_sso"
  | "google_account_auth"
  | "captcha_mfa"
  | "login_form";

export type AuthHandoffStatus =
  | "awaiting_user"
  | "verifying"
  | "authenticated"
  | "partial"
  | "needs_user_action"
  | "failed";

export interface AuthHandoffState {
  kind: AuthHandoffKind;
  status: AuthHandoffStatus;
  originating_url: string | null;
  originating_host: string | null;
  auth_url: string | null;
  service_id: string | null;
  service_name: string | null;
  required_scopes?: string[];
  step_index: number | null;
  approval_id: string | null;
  pre_takeover_url: string | null;
  pre_takeover_cookie_count: number | null;
  pre_takeover_cookie_names_hash?: string | null;
  pre_takeover_had_login_prompt?: boolean;
  verification_evidence: string[];
  reason: string | null;
  started_at: string;
  updated_at: string;
}

export interface InterventionEvent {
  id: string;
  obstacle_kind: ObstacleKind;
  title: string;
  explanation: string;
  unfinished_action: string;
  decision: InterventionAction | "return_control" | "cancelled" | "system_recovery" | null;
  decision_note?: string | null;
  resolved: boolean;
  resumed_cleanly?: boolean;
  created_at: string;
  resolved_at: string | null;
}

export interface VerificationRecord {
  passed: boolean;
  gate_verified?: boolean;
  original_objective?: string;
  goal_category?: GoalCategory;
  required_outcomes?: string[];
  completed_requirements?: string[];
  incomplete_requirements?: string[];
  verification_method?: string;
  browser_evidence?: string[];
  final_decision?: TaskStatus;
  checks?: Record<string, boolean>;
  details?: Record<string, unknown>;
  summary?: string;
  evidence?: string[];
}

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
  screenshot_cloud_status?: ScreenshotCloudStatus | null;
  screenshot_chunk_count?: number | null;
  screenshot_cloud_error?: string | null;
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

export type ReportFormat = "csv" | "xlsx" | "json" | "pdf" | "docx";

export interface ReportFileRecord {
  id: string;
  task_id: string;
  owner_id: string;
  format: ReportFormat;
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

export type AdditionalInstructionStatus =
  | "received"
  | "queued"
  | "resuming"
  | "processing"
  | "executing"
  | "applied"
  | "blocked";

export interface AdditionalInstructionItem {
  id: string;
  text: string;
  created_at: string;
  status?: AdditionalInstructionStatus;
  status_note?: string | null;
  blocked_reason?: string | null;
  client_request_id?: string | null;
  seq?: number | null;
  queued_at?: string | null;
  processed_at?: string | null;
  applied_at?: string | null;
  attempt_number?: number | null;
}

export interface TaskAttemptRecord {
  attempt_number: number;
  task_id: string;
  status: TaskStatus;
  instruction_summary: string;
  started_at: string | null;
  completed_at: string | null;
  step_count: number;
  verification_summary?: string | null;
}

export interface TaskTabBinding {
  task_id: string;
  session_id: string;
  browser_context_id: string;
  page_id: string;
  tab_index: number;
  url: string;
  title: string;
  status: "active" | "idle" | "closed" | "recovered";
  recovered_from_closed_tab?: boolean;
  updated_at: string;
}

export interface PlaybackEventSample {
  type: "waiting" | "stalled" | "playing" | "pause" | "error" | "ended" | "timeupdate";
  current_time: number;
  ready_state: number;
  network_state: number;
  timestamp: string;
}

export interface PlaybackSample {
  captured_at: string;
  url: string;
  video_present: boolean;
  paused: boolean;
  ended: boolean;
  muted: boolean;
  current_time: number;
  duration: number | null;
  ready_state: number;
  network_state: number;
  buffered_ranges: Array<{ start: number; end: number }>;
  error_code: number | null;
  error_message: string | null;
  youtube_error_text: string | null;
}

export interface PlaybackDiagnosticsRecord {
  task_id: string;
  attempt_number: number;
  url: string;
  verified: boolean;
  status: "verified" | "buffering" | "paused" | "error" | "failed" | "needs_user_action" | "no_video";
  observation_window_ms: number;
  started_at: string;
  completed_at: string;
  advance_seconds: number;
  recovery_attempts: number;
  summary: string;
  codec_support: Record<string, string>;
  browser_version: string | null;
  gpu_renderer: string | null;
  samples: PlaybackSample[];
  events: PlaybackEventSample[];
  failed_requests: Array<{ method: string; origin_path: string; status: number | null; error: string | null; timestamp: string }>;
  console_errors: string[];
}

export type TaskBrowserType = "managed" | "my_edge";

export type TaskBrowserConnectionStatus =
  | "pending"
  | "connected"
  | "attached_cdp"
  | "dedicated_fallback"
  | "disconnected"
  | "unavailable"
  | "profile_locked"
  | "cloud_mode_blocked"
  | "error";

export interface EdgeProfileInfo {
  id: string;
  name: string;
  directory: string;
  locked: boolean;
  lock_files: string[];
  is_default: boolean;
}

export interface EdgeCdpProbeResult {
  reachable: boolean;
  cdp_url: string;
  browser: string | null;
  protocol_version: string | null;
  user_agent: string | null;
  ws_endpoint_available: boolean;
  error: string | null;
  checked_at: string;
}

export interface EdgeInstallationInfo {
  installed: boolean;
  executable_path: string | null;
  platform: string;
  all_detected_browsers: Array<{ name: string; path: string }>;
}

export interface BrowserDiagnosticsReport {
  execution_mode: "cloud" | "local";
  platform: string;
  configured_browser_runtime: string;
  edge_installation: EdgeInstallationInfo;
  edge_cdp: EdgeCdpProbeResult;
  profiles: EdgeProfileInfo[];
  profile_user_data_dir: string | null;
  any_profile_locked: boolean;
  local_agent: {
    enabled: boolean;
    reachable: boolean;
    url: string | null;
    edge_detection_supported: boolean;
    error: string | null;
  };
  available_modes: {
    managed: boolean;
    my_edge: boolean;
    my_edge_dedicated_fallback: boolean;
  };
  automation_capabilities: {
    playwright_managed: boolean;
    cdp_attachment: boolean;
    persistent_profile_fallback: boolean;
    manual_takeover: boolean;
    screenshots: boolean;
    workspace_api_independent: boolean;
  };
  session_continuity: {
    active_sessions: number;
    persistent_sessions: number;
    cdp_attached_sessions: number;
  };
  warnings: string[];
  recovery_instructions: string[];
  checked_at: string;
}

export interface TaskRecord {
  id: string;
  owner_id: string;
  short_title?: string | null;
  instruction: string;
  additional_instructions?: AdditionalInstructionItem[];
  parent_task_id?: string | null;
  attempt_number?: number;
  attempt_history?: TaskAttemptRecord[];
  assigned_tab?: TaskTabBinding | null;
  playback_diagnostics?: PlaybackDiagnosticsRecord | null;
  target_url: string | null;
  objective: string | null;
  status: TaskStatus;
  plan: PlanItem[];
  current_step_index: number;
  current_url: string | null;
  session_id: string | null;
  browser_type?: TaskBrowserType;
  browser_session_id?: string | null;
  browser_profile_id?: string | null;
  execution_mode?: "cloud" | "local";
  browser_connection_status?: TaskBrowserConnectionStatus;
  browser_status_message?: string | null;
  browser_use_dedicated_fallback?: boolean;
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
  requested_formats?: ReportFormat[];
  research_stats?: ResearchStats;
  research_candidates?: ResearchCandidate[];
  pending_decision?: PendingUserDecision | null;
  pending_intervention?: PendingIntervention | null;
  intervention_history?: InterventionEvent[];
  auth_handoff?: AuthHandoffState | null;
  verification: VerificationRecord | null;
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
  page_id?: string;
  title: string;
  url: string;
  active: boolean;
  locked_by_task_id?: string | null;
}

export interface BrowserSessionInfo {
  id: string;
  task_id: string | null;
  owner_id: string;
  status: "active" | "idle" | "paused" | "manual_takeover" | "closed" | "expired";
  ownership?: "ephemeral_cloud" | "ephemeral_local" | "managed_persistent" | "external_cdp";
  browser_type?: TaskBrowserType;
  browser_profile_id?: string | null;
  browser_connection_status?: TaskBrowserConnectionStatus;
  persistent?: boolean;
  keep_browser_open?: boolean;
  locked?: boolean;
  locked_by_task_id?: string | null;
  profile_dir?: string | null;
  cdp_url?: string | null;
  last_error?: string | null;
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

export type ScreenshotCloudStatus =
  | "pending"
  | "uploading"
  | "synced"
  | "failed"
  | "quota_exceeded"
  | "local_only";

export type ScreenshotErrorCategory =
  | "daily_quota_exhausted"
  | "rate_limited"
  | "network_transient"
  | "auth_error"
  | "permission_denied"
  | "validation_error"
  | "corrupted"
  | "incomplete"
  | "unknown";

export interface ScreenshotSyncQueueState {
  paused: boolean;
  error_category: ScreenshotErrorCategory | null;
  pause_reason: string | null;
  paused_at: string | null;
  resume_after: string | null;
  last_error: string | null;
  paused_message: string | null;
}

export interface TaskScreenshotMeta {
  task_id: string;
  filename: string;
  step_index: number | null;
  mime_type: string;
  size_bytes: number;
  sha256: string | null;
  cloud_status: ScreenshotCloudStatus;
  cloud_provider: string | null;
  cloud_screenshot_id: string | null;
  cloud_chunk_count: number | null;
  cloud_uploaded_at: string | null;
  cloud_error: string | null;
  error_category?: ScreenshotErrorCategory | null;
  retry_count?: number;
  next_retry_at?: string | null;
  duplicate_of?: string | null;
  verified_at?: string | null;
  created_at: string;
  has_local_cache: boolean;
}

export interface UserRecord {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  password_salt: string;
  email_verified: boolean;
  firebase_uid?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface PublicUser {
  id: string;
  email: string;
  display_name: string;
  email_verified: boolean;
  firebase_uid?: string | null;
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
  verification: VerificationRecord;
  timings: TaskTimings;
  research_summary?: {
    mode: ResearchMode;
    requested_fields: string[];
    requested_formats?: ReportFormat[];
    stats: ResearchStats;
    pages_visited: string[];
    candidates: ResearchCandidate[];
    report_requested: boolean;
    limitations?: string[];
  };
  metadata: Record<string, unknown>;
}
