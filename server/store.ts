import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROJECT_ROOT } from "./paths.ts";
import { enforceTaskCompletionTransition } from "./completionVerifier.ts";
import {
  clampTaskTimeoutMs,
  getEnvTaskTimeoutMs,
  getSafeEnvModel,
  validateModelName,
} from "./modelConfig.ts";
import {
  TERMINAL_TASK_STATUSES,
  type ActionType,
  type AdditionalInstructionItem,
  type AdditionalInstructionStatus,
  type ApprovalRecord,
  type AuthHandoffState,
  type CrmRecord,
  type DownloadRecord,
  type DownloadStatus,
  type DuplicatePolicy,
  type DownloadFileCategory,
  type EmailVerificationRecord,
  type IntegrationConfig,
  type InterventionEvent,
  type PasswordResetRecord,
  type PendingIntervention,
  type PlanItem,
  type PlaybackDiagnosticsRecord,
  type ReportFileRecord,
  type ResearchCandidate,
  type ResearchMode,
  type ResearchStats,
  type ScreenshotCloudStatus,
  type ScreenshotErrorCategory,
  type ScreenshotSyncQueueState,
  type SessionTokenRecord,
  type StepRecord,
  type StepStatus,
  type TaskAttemptRecord,
  type TaskBrowserConnectionStatus,
  type TaskBrowserType,
  type TaskRecord,
  type TaskScreenshotMeta,
  type TaskStatus,
  type TaskTabBinding,
  type UserRecord,
  type UserSettings,
  type VerificationRecord,
} from "./types.ts";

export const DATA_DIR = path.resolve(PROJECT_ROOT, "data");
export const SCREENSHOTS_DIR = path.join(DATA_DIR, "screenshots");
export const REPORTS_DIR = path.join(DATA_DIR, "reports");
export const DOWNLOADS_DIR = path.join(DATA_DIR, "downloads");
export const DB_FILE = path.join(DATA_DIR, "z-operator.db");
const LEGACY_STORE_FILE = path.join(DATA_DIR, "z-operator-store.json");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
fs.mkdirSync(REPORTS_DIR, { recursive: true });
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

export function utcNowIso(): string {
  return new Date().toISOString();
}

export function formatCrmTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

// Initialize SQLite database instance with rollback journal mode (safe across container restarts) and foreign keys
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = DELETE;
  PRAGMA synchronous = FULL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    email_verified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS password_resets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    reset_code TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS email_verifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    verification_code TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS session_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_settings (
    owner_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    model_name TEXT NOT NULL,
    max_steps INTEGER NOT NULL,
    step_timeout_ms INTEGER NOT NULL,
    task_timeout_ms INTEGER NOT NULL,
    max_concurrent_sessions INTEGER NOT NULL,
    capture_screenshots INTEGER NOT NULL,
    block_private_networks INTEGER NOT NULL,
    require_approval_for_writes INTEGER NOT NULL,
    retention_days INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    short_title TEXT,
    instruction TEXT NOT NULL,
    additional_instructions_json TEXT,
    target_url TEXT,
    objective TEXT,
    status TEXT NOT NULL,
    plan_json TEXT,
    current_step_index INTEGER NOT NULL DEFAULT 0,
    current_url TEXT,
    session_id TEXT,
    max_steps INTEGER NOT NULL DEFAULT 15,
    manual_takeover INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT,
    elapsed_ms INTEGER,
    task_timeout_ms INTEGER,
    approval_wait_ms INTEGER NOT NULL DEFAULT 0,
    model_name TEXT,
    extracted_records_json TEXT,
    report_json TEXT,
    report_ids_json TEXT,
    error_stage TEXT,
    error_message TEXT,
    logs_json TEXT,
    research_mode TEXT,
    requested_fields_json TEXT,
    research_stats_json TEXT,
    research_candidates_json TEXT,
    pending_decision_json TEXT,
    pending_intervention_json TEXT,
    intervention_history_json TEXT,
    auth_handoff_json TEXT,
    browser_type TEXT NOT NULL DEFAULT 'managed',
    browser_session_id TEXT,
    browser_profile_id TEXT,
    execution_mode TEXT,
    browser_connection_status TEXT,
    browser_status_message TEXT,
    browser_use_dedicated_fallback INTEGER NOT NULL DEFAULT 0,
    verification_json TEXT
  );

  CREATE TABLE IF NOT EXISTS task_steps (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    step_index INTEGER NOT NULL,
    action_type TEXT NOT NULL,
    tool_name TEXT,
    description TEXT NOT NULL,
    reason TEXT,
    status TEXT NOT NULL,
    url TEXT,
    screenshot_path TEXT,
    timestamp TEXT NOT NULL,
    duration_ms INTEGER,
    error TEXT,
    observation_summary TEXT,
    PRIMARY KEY (task_id, step_index)
  );

  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    step_index INTEGER NOT NULL,
    tool_name TEXT NOT NULL,
    action_type TEXT NOT NULL,
    target_url TEXT NOT NULL,
    description TEXT NOT NULL,
    details_json TEXT NOT NULL,
    rationale TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    screenshot_path TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    wait_ms INTEGER
  );

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    format TEXT NOT NULL,
    filename TEXT NOT NULL,
    source_url TEXT,
    record_count INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    download_count INTEGER NOT NULL DEFAULT 0,
    last_downloaded_at TEXT,
    report_data_json TEXT
  );

  CREATE TABLE IF NOT EXISTS integrations (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    description TEXT NOT NULL,
    auth_type TEXT NOT NULL,
    auth_notes TEXT NOT NULL,
    status TEXT NOT NULL,
    last_checked_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS crm_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    enquiry TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Pending',
    timestamp TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS downloads (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    report_id TEXT REFERENCES reports(id) ON DELETE SET NULL,
    source_url TEXT,
    filename TEXT NOT NULL,
    safe_filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_category TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    bytes_downloaded INTEGER NOT NULL DEFAULT 0,
    progress INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    approval_id TEXT,
    duplicate_policy TEXT NOT NULL DEFAULT 'rename',
    destination_folder TEXT NOT NULL DEFAULT 'Downloads',
    local_path TEXT,
    stored_path TEXT,
    sha256 TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS voice_vocabulary (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    term TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'custom',
    hints TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS voice_recordings (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    task_id TEXT,
    stored_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    duration_ms INTEGER,
    pass1_transcript TEXT,
    corrected_transcript TEXT,
    detected_language TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS task_screenshots (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    step_index INTEGER,
    mime_type TEXT NOT NULL DEFAULT 'image/png',
    data BLOB NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    cloud_status TEXT NOT NULL DEFAULT 'pending',
    cloud_provider TEXT,
    cloud_screenshot_id TEXT,
    cloud_chunk_count INTEGER,
    cloud_uploaded_at TEXT,
    cloud_error TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (task_id, filename)
  );

  CREATE TABLE IF NOT EXISTS screenshot_sync_state (
    owner_id TEXT PRIMARY KEY,
    paused INTEGER NOT NULL DEFAULT 0,
    error_category TEXT,
    pause_reason TEXT,
    paused_at TEXT,
    resume_after TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS task_instructions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    client_request_id TEXT,
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'received',
    status_note TEXT,
    blocked_reason TEXT,
    attempt_number INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    queued_at TEXT,
    processed_at TEXT,
    applied_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_task_instructions_dedupe
    ON task_instructions(task_id, client_request_id)
    WHERE client_request_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_task_instructions_task_seq
    ON task_instructions(task_id, seq ASC);
  CREATE INDEX IF NOT EXISTS idx_tasks_owner ON tasks(owner_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_task_steps_task ON task_steps(task_id, step_index);
  CREATE INDEX IF NOT EXISTS idx_task_screenshots_task ON task_screenshots(task_id);
  CREATE INDEX IF NOT EXISTS idx_approvals_owner ON approvals(owner_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_approvals_task ON approvals(task_id);
  CREATE INDEX IF NOT EXISTS idx_reports_owner ON reports(owner_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_reports_task ON reports(task_id);
  CREATE INDEX IF NOT EXISTS idx_downloads_owner ON downloads(owner_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_downloads_task ON downloads(task_id);
  CREATE INDEX IF NOT EXISTS idx_voice_vocab_owner ON voice_vocabulary(owner_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_voice_rec_owner ON voice_recordings(owner_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_integrations_owner ON integrations(owner_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON session_tokens(user_id);
  CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id);
  CREATE INDEX IF NOT EXISTS idx_password_resets_token ON password_resets(token_hash);
  CREATE INDEX IF NOT EXISTS idx_email_verif_user ON email_verifications(user_id);
  CREATE INDEX IF NOT EXISTS idx_email_verif_token ON email_verifications(token_hash);
`);

// Safe idempotent column migrations for existing databases
const existingTaskCols = (
  db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>
).map((c) => c.name);
if (!existingTaskCols.includes("short_title")) {
  db.exec("ALTER TABLE tasks ADD COLUMN short_title TEXT");
}
if (!existingTaskCols.includes("additional_instructions_json")) {
  db.exec("ALTER TABLE tasks ADD COLUMN additional_instructions_json TEXT");
}
if (!existingTaskCols.includes("pending_intervention_json")) {
  db.exec("ALTER TABLE tasks ADD COLUMN pending_intervention_json TEXT");
}
if (!existingTaskCols.includes("intervention_history_json")) {
  db.exec("ALTER TABLE tasks ADD COLUMN intervention_history_json TEXT");
}
if (!existingTaskCols.includes("auth_handoff_json")) {
  db.exec("ALTER TABLE tasks ADD COLUMN auth_handoff_json TEXT");
}
if (!existingTaskCols.includes("parent_task_id")) {
  db.exec("ALTER TABLE tasks ADD COLUMN parent_task_id TEXT");
}
if (!existingTaskCols.includes("attempt_number")) {
  db.exec("ALTER TABLE tasks ADD COLUMN attempt_number INTEGER NOT NULL DEFAULT 1");
}
if (!existingTaskCols.includes("attempt_history_json")) {
  db.exec("ALTER TABLE tasks ADD COLUMN attempt_history_json TEXT");
}
if (!existingTaskCols.includes("assigned_tab_json")) {
  db.exec("ALTER TABLE tasks ADD COLUMN assigned_tab_json TEXT");
}
if (!existingTaskCols.includes("playback_diagnostics_json")) {
  db.exec("ALTER TABLE tasks ADD COLUMN playback_diagnostics_json TEXT");
}
if (!existingTaskCols.includes("browser_type")) {
  db.exec("ALTER TABLE tasks ADD COLUMN browser_type TEXT NOT NULL DEFAULT 'managed'");
}
if (!existingTaskCols.includes("browser_session_id")) {
  db.exec("ALTER TABLE tasks ADD COLUMN browser_session_id TEXT");
}
if (!existingTaskCols.includes("browser_profile_id")) {
  db.exec("ALTER TABLE tasks ADD COLUMN browser_profile_id TEXT");
}
if (!existingTaskCols.includes("execution_mode")) {
  db.exec("ALTER TABLE tasks ADD COLUMN execution_mode TEXT");
}
if (!existingTaskCols.includes("browser_connection_status")) {
  db.exec("ALTER TABLE tasks ADD COLUMN browser_connection_status TEXT");
}
if (!existingTaskCols.includes("browser_status_message")) {
  db.exec("ALTER TABLE tasks ADD COLUMN browser_status_message TEXT");
}
if (!existingTaskCols.includes("browser_use_dedicated_fallback")) {
  db.exec("ALTER TABLE tasks ADD COLUMN browser_use_dedicated_fallback INTEGER NOT NULL DEFAULT 0");
}

const existingUserCols = (
  db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>
).map((c) => c.name);
if (!existingUserCols.includes("firebase_uid")) {
  db.exec("ALTER TABLE users ADD COLUMN firebase_uid TEXT");
}

const existingShotCols = (
  db.prepare("PRAGMA table_info(task_screenshots)").all() as Array<{ name: string }>
).map((c) => c.name);
const shotColumnMigrations: Array<[string, string]> = [
  ["step_index", "INTEGER"],
  ["sha256", "TEXT"],
  ["cloud_status", "TEXT NOT NULL DEFAULT 'pending'"],
  ["cloud_provider", "TEXT"],
  ["cloud_screenshot_id", "TEXT"],
  ["cloud_chunk_count", "INTEGER"],
  ["cloud_uploaded_at", "TEXT"],
  ["cloud_error", "TEXT"],
  ["error_category", "TEXT"],
  ["retry_count", "INTEGER NOT NULL DEFAULT 0"],
  ["next_retry_at", "TEXT"],
  ["last_attempt_at", "TEXT"],
  ["duplicate_of", "TEXT"],
  ["verified_at", "TEXT"],
];
for (const [col, def] of shotColumnMigrations) {
  if (!existingShotCols.includes(col)) {
    db.exec(`ALTER TABLE task_screenshots ADD COLUMN ${col} ${def}`);
  }
}

db.exec("CREATE INDEX IF NOT EXISTS idx_task_screenshots_sha ON task_screenshots(sha256)");
db.exec("CREATE INDEX IF NOT EXISTS idx_task_screenshots_status ON task_screenshots(cloud_status)");

export function deriveShortTaskTitle(instruction: string): string {
  const cleaned = String(instruction || "")
    .replace(/https?:\/\/\S+/gi, (match) => {
      try {
        return new URL(match).hostname.replace(/^www\./i, "");
      } catch {
        return "";
      }
    })
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Untitled Task";
  const stripped = cleaned
    .replace(
      /^(please\s+|kindly\s+|can you\s+|could you\s+|i want you to\s+|i want to\s+|help me\s+)/i,
      ""
    )
    .replace(/[,:;.\-–—]+$/g, "")
    .trim();
  const base = stripped || cleaned;
  const words = base.split(/\s+/).filter(Boolean);
  let title = words.slice(0, 6).join(" ");
  if (title.length > 48) {
    title = title.slice(0, 48).replace(/\s+\S*$/, "").trim();
  }
  const truncated = title.length < base.length;
  title = title.replace(/[,:;.\-–—]+$/g, "").trim();
  if (!title) title = base.slice(0, 48).trim();
  const capitalized = title.charAt(0).toUpperCase() + title.slice(1);
  return truncated ? `${capitalized}...` : capitalized;
}

function parseAdditionalInstructions(raw: unknown): AdditionalInstructionItem[] {
  if (!raw) return [];
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];
    const validStatuses = new Set<string>([
      "received",
      "queued",
      "resuming",
      "processing",
      "executing",
      "applied",
      "blocked",
    ]);
    return parsed
      .filter((item) => item && typeof item === "object" && typeof item.text === "string" && item.text.trim())
      .map((item) => {
        const entry: AdditionalInstructionItem = {
          id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : crypto.randomUUID(),
          text: String(item.text).trim().slice(0, 2000),
          created_at:
            typeof item.created_at === "string" && item.created_at.trim()
              ? item.created_at.trim()
              : utcNowIso(),
        };
        if (typeof item.status === "string" && validStatuses.has(item.status)) {
          entry.status = item.status as AdditionalInstructionStatus;
        }
        if (typeof item.status_note === "string" && item.status_note.trim()) {
          entry.status_note = item.status_note.trim().slice(0, 400);
        }
        if (typeof item.blocked_reason === "string" && item.blocked_reason.trim()) {
          entry.blocked_reason = item.blocked_reason.trim().slice(0, 400);
        }
        if (typeof item.client_request_id === "string" && item.client_request_id.trim()) {
          entry.client_request_id = item.client_request_id.trim().slice(0, 128);
        }
        if (typeof item.seq === "number" && Number.isFinite(item.seq)) {
          entry.seq = Math.floor(item.seq);
        }
        if (typeof item.queued_at === "string" && item.queued_at.trim()) {
          entry.queued_at = item.queued_at.trim();
        }
        if (typeof item.processed_at === "string" && item.processed_at.trim()) {
          entry.processed_at = item.processed_at.trim();
        }
        if (typeof item.applied_at === "string" && item.applied_at.trim()) {
          entry.applied_at = item.applied_at.trim();
        }
        if (typeof item.attempt_number === "number" && Number.isFinite(item.attempt_number)) {
          entry.attempt_number = Math.max(1, Math.floor(item.attempt_number));
        }
        return entry;
      })
      .slice(-100);
  } catch {
    return [];
  }
}

function rowToInstructionItem(r: Record<string, unknown>): AdditionalInstructionItem {
  return {
    id: String(r.id),
    text: String(r.text),
    created_at: String(r.created_at),
    status: (r.status ? String(r.status) : "received") as AdditionalInstructionStatus,
    status_note: r.status_note ? String(r.status_note) : null,
    blocked_reason: r.blocked_reason ? String(r.blocked_reason) : null,
    client_request_id: r.client_request_id ? String(r.client_request_id) : null,
    seq: r.seq !== null && r.seq !== undefined ? Number(r.seq) : null,
    queued_at: r.queued_at ? String(r.queued_at) : null,
    processed_at: r.processed_at ? String(r.processed_at) : null,
    applied_at: r.applied_at ? String(r.applied_at) : null,
    attempt_number:
      r.attempt_number !== null && r.attempt_number !== undefined
        ? Number(r.attempt_number)
        : 1,
  };
}

function syncTaskInstructionsJson(taskId: string, ownerId: string): AdditionalInstructionItem[] {
  const rows = db
    .prepare(
      `SELECT seq, id, text, status, status_note, blocked_reason, client_request_id,
              attempt_number, created_at, queued_at, processed_at, applied_at
       FROM task_instructions
       WHERE task_id = ? AND owner_id = ?
       ORDER BY seq ASC`
    )
    .all(taskId, ownerId) as Array<Record<string, unknown>>;
  const items = rows.map(rowToInstructionItem).slice(-100);
  db.prepare(
    "UPDATE tasks SET additional_instructions_json = ? WHERE id = ? AND owner_id = ?"
  ).run(JSON.stringify(items), taskId, ownerId);
  return items;
}

function backfillTaskInstructionsTable(): void {
  try {
    const taskRows = db
      .prepare(
        "SELECT id, owner_id, attempt_number, additional_instructions_json FROM tasks WHERE additional_instructions_json IS NOT NULL"
      )
      .all() as Array<{
      id: string;
      owner_id: string;
      attempt_number: number | null;
      additional_instructions_json: string;
    }>;
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO task_instructions (
        id, task_id, owner_id, client_request_id, text, status, status_note,
        blocked_reason, attempt_number, created_at, queued_at, processed_at, applied_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of taskRows) {
      const items = parseAdditionalInstructions(row.additional_instructions_json);
      for (const item of items) {
        insertStmt.run(
          item.id,
          row.id,
          row.owner_id,
          item.client_request_id ?? null,
          item.text,
          item.status ?? "received",
          item.status_note ?? null,
          item.blocked_reason ?? null,
          item.attempt_number ?? row.attempt_number ?? 1,
          item.created_at,
          item.queued_at ?? item.created_at,
          item.processed_at ?? null,
          item.applied_at ?? (item.status === "applied" ? item.processed_at ?? item.created_at : null)
        );
      }
    }
  } catch (err) {
    console.warn(
      "[store] task_instructions backfill skipped:",
      err instanceof Error ? err.message : err
    );
  }
}

backfillTaskInstructionsTable();

// Seed default CRM records if empty
const crmCountRow = db.prepare("SELECT COUNT(*) as count FROM crm_records").get() as { count: number };
if (!crmCountRow || crmCountRow.count === 0) {
  const insertCrm = db.prepare(
    "INSERT INTO crm_records (name, email, enquiry, status, timestamp) VALUES (?, ?, ?, ?, ?)"
  );
  insertCrm.run(
    "Aarav Mehta",
    "aarav.mehta@acmecorp.example",
    "Interested in annual team licensing for 25 seats.",
    "Pending",
    "2026-12-22 10:15:00"
  );
  insertCrm.run(
    "Elena Rostova",
    "elena@northwind.example",
    "Requesting a technical demo for SSO and audit logging.",
    "Pending",
    "2026-12-23 09:40:12"
  );
}

// Crash / restart recovery: Active tasks from a killed process must never remain stuck in running state or be marked completed
{
  const activeRows = db
    .prepare(
      `SELECT id, current_url, extracted_records_json, report_ids_json, pending_intervention_json, intervention_history_json
       FROM tasks
       WHERE status IN ('running', 'planning', 'resuming', 'waiting_for_approval', 'awaiting_decision', 'needs_user_action')`
    )
    .all() as Array<Record<string, unknown>>;

  const recoverStmt = db.prepare(`
    UPDATE tasks
    SET status = 'needs_user_action',
        session_id = NULL,
        manual_takeover = 0,
        pending_decision_json = NULL,
        pending_intervention_json = ?,
        intervention_history_json = ?,
        error_stage = 'session_lost_on_restart',
        error_message = 'Backend restarted while this task was awaiting execution or user action. Recorded history is preserved, and the live browser session was closed.'
    WHERE id = ?
  `);

  for (const r of activeRows) {
    let extractedCount = 0;
    let reportCount = 0;
    try {
      extractedCount = JSON.parse(String(r.extracted_records_json || "[]")).length;
    } catch {
      extractedCount = 0;
    }
    try {
      reportCount = JSON.parse(String(r.report_ids_json || "[]")).length;
    } catch {
      reportCount = 0;
    }
    const hasPartial = extractedCount > 0 || reportCount > 0;
    const completedSummary: string[] = [];
    if (extractedCount > 0) completedSummary.push(`Preserved ${extractedCount} extracted record(s).`);
    if (reportCount > 0) completedSummary.push(`Preserved ${reportCount} stored report(s).`);

    let existingHistory: InterventionEvent[] = [];
    try {
      const parsedHist = JSON.parse(String(r.intervention_history_json || "[]"));
      if (Array.isArray(parsedHist)) existingHistory = parsedHist;
    } catch {
      existingHistory = [];
    }

    const recoveryId = crypto.randomUUID();
    const nowIso = utcNowIso();
    const pendingIntervention: PendingIntervention = {
      id: recoveryId,
      obstacle_kind: "navigation_interrupted",
      title: "Backend restarted while task was in progress",
      explanation:
        "The server restarted, which closed the temporary live browser session. Preserved task history and data remain intact — choose Rerun Task, Finish Partial Results, or Stop cleanly.",
      unfinished_action: "Resume live browser execution after server restart",
      completed_summary: completedSummary,
      remaining_summary: ["Re-open live session or finalize with preserved results."],
      target_url: r.current_url ? String(r.current_url) : null,
      screenshot_path: null,
      available_actions: hasPartial
        ? ["retry", "finish_partial", "stop_task"]
        : ["retry", "stop_task"],
      recommended_action: hasPartial ? "finish_partial" : "retry",
      can_finish_partial: hasPartial,
      created_at: nowIso,
    };

    if (!r.pending_intervention_json) {
      existingHistory.push({
        id: recoveryId,
        obstacle_kind: pendingIntervention.obstacle_kind,
        title: pendingIntervention.title,
        explanation: pendingIntervention.explanation,
        unfinished_action: pendingIntervention.unfinished_action,
        decision: null,
        resolved: false,
        created_at: nowIso,
        resolved_at: null,
      });
    }

    recoverStmt.run(
      JSON.stringify(pendingIntervention),
      JSON.stringify(existingHistory.slice(-50)),
      String(r.id)
    );
  }
}

// Clean expired session tokens on startup
db.prepare("DELETE FROM session_tokens WHERE expires_at <= ?").run(utcNowIso());

// Automatic migration from legacy JSON file if present
function migrateLegacyJsonStore(): void {
  if (!fs.existsSync(LEGACY_STORE_FILE)) return;
  try {
    const raw = fs.readFileSync(LEGACY_STORE_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    const nowIso = utcNowIso();

    // Migrate users
    if (Array.isArray(parsed.users)) {
      const insUser = db.prepare(
        "INSERT OR IGNORE INTO users (id, email, display_name, password_hash, password_salt, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      );
      for (const u of parsed.users) {
        if (u.id && u.email && u.password_hash) {
          insUser.run(
            u.id,
            u.email.toLowerCase().trim(),
            u.display_name || u.email.split("@")[0],
            u.password_hash,
            u.password_salt || "",
            u.email_verified ? 1 : 0,
            u.created_at || nowIso,
            nowIso
          );
        }
      }
    }

    // Migrate sessions
    if (Array.isArray(parsed.sessions)) {
      const insSession = db.prepare(
        "INSERT OR IGNORE INTO session_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
      );
      for (const s of parsed.sessions) {
        if (s.token_hash && s.user_id && new Date(s.expires_at).getTime() > Date.now()) {
          try {
            insSession.run(s.token_hash, s.user_id, s.created_at || nowIso, s.expires_at);
          } catch {
            // Ignore if user does not exist
          }
        }
      }
    }

    // Migrate tasks
    if (Array.isArray(parsed.tasks)) {
      for (const t of parsed.tasks) {
        if (t.id && t.owner_id) {
          try {
            createOrMigrateTask(t);
          } catch {
            // Ignore
          }
        }
      }
    }

    // Migrate steps
    if (parsed.stepsByTask && typeof parsed.stepsByTask === "object") {
      const insStep = db.prepare(
        "INSERT OR IGNORE INTO task_steps (task_id, step_index, action_type, tool_name, description, reason, status, url, screenshot_path, timestamp, duration_ms, error, observation_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      for (const [taskId, steps] of Object.entries(parsed.stepsByTask)) {
        if (Array.isArray(steps)) {
          for (const s of steps) {
            try {
              insStep.run(
                taskId,
                s.step_index,
                s.action_type || "readonly",
                s.tool_name ?? null,
                s.description || "",
                s.reason ?? null,
                s.status || "done",
                s.url ?? null,
                s.screenshot_path ?? null,
                s.timestamp || nowIso,
                s.duration_ms ?? null,
                s.error ?? null,
                s.observation_summary ?? null
              );
            } catch {
              // Ignore
            }
          }
        }
      }
    }

    // Migrate approvals
    if (Array.isArray(parsed.approvals)) {
      const insAppr = db.prepare(
        "INSERT OR IGNORE INTO approvals (id, task_id, owner_id, step_index, tool_name, action_type, target_url, description, details_json, rationale, status, reason, screenshot_path, created_at, decided_at, wait_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      for (const a of parsed.approvals) {
        try {
          insAppr.run(
            a.id,
            a.task_id,
            a.owner_id,
            a.step_index,
            a.tool_name || "action",
            a.action_type || "consequential",
            a.target_url || "",
            a.description || "",
            JSON.stringify(a.details || {}),
            a.rationale || "",
            a.status || "pending",
            a.reason ?? null,
            a.screenshot_path ?? null,
            a.created_at || nowIso,
            a.decided_at ?? null,
            a.wait_ms ?? null
          );
        } catch {
          // Ignore
        }
      }
    }

    // Migrate reports
    if (Array.isArray(parsed.reports)) {
      const insRep = db.prepare(
        "INSERT OR IGNORE INTO reports (id, task_id, owner_id, format, filename, source_url, record_count, size_bytes, created_at, download_count, last_downloaded_at, report_data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      for (const r of parsed.reports) {
        try {
          insRep.run(
            r.id,
            r.task_id,
            r.owner_id,
            r.format,
            r.filename,
            r.source_url ?? null,
            r.record_count ?? 0,
            r.size_bytes ?? 0,
            r.created_at || nowIso,
            r.download_count ?? 0,
            r.last_downloaded_at ?? null,
            r.report_data_json ?? null
          );
        } catch {
          // Ignore
        }
      }
    }

    // Rename migrated legacy file so it does not re-import
    try {
      fs.renameSync(LEGACY_STORE_FILE, `${LEGACY_STORE_FILE}.migrated`);
    } catch {
      // Ignore
    }
  } catch (err) {
    console.error("Failed migrating legacy JSON store to SQLite:", err);
  }
}

function createOrMigrateTask(t: Partial<TaskRecord>): void {
  const shortTitle =
    typeof t.short_title === "string" && t.short_title.trim()
      ? t.short_title.trim().slice(0, 120)
      : deriveShortTaskTitle(t.instruction || "");
  const ins = db.prepare(`
    INSERT OR IGNORE INTO tasks (
      id, owner_id, short_title, instruction, additional_instructions_json, target_url, objective, status, plan_json,
      current_step_index, current_url, session_id, max_steps, manual_takeover,
      created_at, started_at, completed_at, elapsed_ms, task_timeout_ms,
      approval_wait_ms, model_name, extracted_records_json, report_json,
      report_ids_json, error_stage, error_message, logs_json, research_mode,
      requested_fields_json, research_stats_json, research_candidates_json,
      pending_decision_json, pending_intervention_json, intervention_history_json, verification_json
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?
    )
  `);
  ins.run(
    t.id || "",
    t.owner_id || "",
    shortTitle,
    t.instruction || "",
    JSON.stringify(parseAdditionalInstructions(t.additional_instructions)),
    t.target_url ?? null,
    t.objective ?? null,
    t.status || "partial",
    JSON.stringify(t.plan || []),
    t.current_step_index ?? 0,
    t.current_url ?? null,
    null,
    t.max_steps ?? 15,
    t.manual_takeover ? 1 : 0,
    t.created_at || utcNowIso(),
    t.started_at ?? null,
    t.completed_at ?? null,
    t.elapsed_ms ?? null,
    t.task_timeout_ms ?? getEnvTaskTimeoutMs(),
    t.approval_wait_ms ?? 0,
    t.model_name ?? null,
    JSON.stringify(t.extracted_records || []),
    t.report_json ?? null,
    JSON.stringify(t.report_ids || []),
    t.error_stage ?? null,
    t.error_message ?? null,
    JSON.stringify(t.logs || []),
    t.research_mode ?? "general",
    JSON.stringify(t.requested_fields || []),
    t.research_stats ? JSON.stringify(t.research_stats) : null,
    t.research_candidates ? JSON.stringify(t.research_candidates) : null,
    t.pending_decision ? JSON.stringify(t.pending_decision) : null,
    t.pending_intervention ? JSON.stringify(t.pending_intervention) : null,
    t.intervention_history ? JSON.stringify(t.intervention_history) : null,
    t.verification ? JSON.stringify(t.verification) : null
  );
}

migrateLegacyJsonStore();

export function flushStoreNow(): void {
  try {
    db.exec("PRAGMA optimize;");
  } catch {
    // Ignore optimize errors
  }
}

// ---- Users & Authentication ----
export function getUserById(id: string): UserRecord | null {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    email: String(row.email),
    display_name: String(row.display_name),
    password_hash: String(row.password_hash),
    password_salt: String(row.password_salt),
    email_verified: Boolean(row.email_verified),
    firebase_uid: row.firebase_uid ? String(row.firebase_uid) : null,
    created_at: String(row.created_at),
    updated_at: row.updated_at ? String(row.updated_at) : undefined,
  };
}

export function getUserByEmail(email: string): UserRecord | null {
  const normalized = email.trim().toLowerCase();
  const row = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(normalized) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    email: String(row.email),
    display_name: String(row.display_name),
    password_hash: String(row.password_hash),
    password_salt: String(row.password_salt),
    email_verified: Boolean(row.email_verified),
    firebase_uid: row.firebase_uid ? String(row.firebase_uid) : null,
    created_at: String(row.created_at),
    updated_at: row.updated_at ? String(row.updated_at) : undefined,
  };
}

export function setUserFirebaseUid(userId: string, firebaseUid: string): void {
  if (!userId || !firebaseUid) return;
  const now = utcNowIso();
  db.prepare("UPDATE users SET firebase_uid = ?, updated_at = ? WHERE id = ?").run(
    firebaseUid.trim().slice(0, 128),
    now,
    userId
  );
}

export function saveUser(user: UserRecord): UserRecord {
  const now = utcNowIso();
  const stmt = db.prepare(`
    INSERT INTO users (id, email, display_name, password_hash, password_salt, email_verified, firebase_uid, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      email = excluded.email,
      display_name = excluded.display_name,
      password_hash = excluded.password_hash,
      password_salt = excluded.password_salt,
      email_verified = excluded.email_verified,
      firebase_uid = coalesce(excluded.firebase_uid, users.firebase_uid),
      updated_at = excluded.updated_at
  `);
  stmt.run(
    user.id,
    user.email.toLowerCase().trim(),
    user.display_name.trim(),
    user.password_hash,
    user.password_salt,
    user.email_verified ? 1 : 0,
    user.firebase_uid ?? null,
    user.created_at || now,
    now
  );
  return { ...user, updated_at: now };
}

export function updateUserProfile(userId: string, displayName: string): UserRecord | null {
  const now = utcNowIso();
  const stmt = db.prepare("UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?");
  const res = stmt.run(displayName.trim().slice(0, 60), now, userId);
  if (res.changes === 0) return null;
  return getUserById(userId);
}

export function updateUserPassword(userId: string, passwordSalt: string, passwordHash: string): boolean {
  const now = utcNowIso();
  const stmt = db.prepare("UPDATE users SET password_salt = ?, password_hash = ?, updated_at = ? WHERE id = ?");
  const res = stmt.run(passwordSalt, passwordHash, now, userId);
  return res.changes > 0;
}

export function markEmailVerified(userId: string): boolean {
  const now = utcNowIso();
  const stmt = db.prepare("UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?");
  const res = stmt.run(now, userId);
  return res.changes > 0;
}

// ---- Password Reset & Email Verification Records ----
export function savePasswordReset(rec: PasswordResetRecord): void {
  const stmt = db.prepare(
    "INSERT INTO password_resets (id, user_id, token_hash, reset_code, expires_at, used, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  stmt.run(rec.id, rec.user_id, rec.token_hash, rec.reset_code, rec.expires_at, rec.used ? 1 : 0, rec.created_at);
}

export function findValidPasswordReset(
  userId: string,
  tokenHashOrCode: string
): PasswordResetRecord | null {
  const nowIso = utcNowIso();
  const row = db
    .prepare(
      "SELECT * FROM password_resets WHERE user_id = ? AND (token_hash = ? OR reset_code = ?) AND used = 0 AND expires_at > ? ORDER BY created_at DESC LIMIT 1"
    )
    .get(userId, tokenHashOrCode, tokenHashOrCode, nowIso) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    token_hash: String(row.token_hash),
    reset_code: String(row.reset_code),
    expires_at: String(row.expires_at),
    used: Boolean(row.used),
    created_at: String(row.created_at),
  };
}

export function markPasswordResetUsed(id: string): void {
  db.prepare("UPDATE password_resets SET used = 1 WHERE id = ?").run(id);
}

export function saveEmailVerification(rec: EmailVerificationRecord): void {
  const stmt = db.prepare(
    "INSERT INTO email_verifications (id, user_id, token_hash, verification_code, expires_at, verified, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  stmt.run(
    rec.id,
    rec.user_id,
    rec.token_hash,
    rec.verification_code,
    rec.expires_at,
    rec.verified ? 1 : 0,
    rec.created_at
  );
}

export function findValidEmailVerification(
  userId: string,
  tokenHashOrCode: string
): EmailVerificationRecord | null {
  const nowIso = utcNowIso();
  const row = db
    .prepare(
      "SELECT * FROM email_verifications WHERE user_id = ? AND (token_hash = ? OR verification_code = ?) AND verified = 0 AND expires_at > ? ORDER BY created_at DESC LIMIT 1"
    )
    .get(userId, tokenHashOrCode, tokenHashOrCode, nowIso) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    token_hash: String(row.token_hash),
    verification_code: String(row.verification_code),
    expires_at: String(row.expires_at),
    verified: Boolean(row.verified),
    created_at: String(row.created_at),
  };
}

export function markEmailVerificationUsed(id: string): void {
  db.prepare("UPDATE email_verifications SET verified = 1 WHERE id = ?").run(id);
}

// ---- Session Tokens ----
export function saveSessionToken(token: SessionTokenRecord): void {
  const stmt = db.prepare(
    "INSERT OR REPLACE INTO session_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
  );
  stmt.run(token.token_hash, token.user_id, token.created_at, token.expires_at);
}

export function getSessionToken(tokenHash: string): SessionTokenRecord | null {
  const row = db.prepare("SELECT * FROM session_tokens WHERE token_hash = ?").get(tokenHash) as Record<string, unknown> | undefined;
  if (!row) return null;
  if (new Date(String(row.expires_at)).getTime() <= Date.now()) {
    db.prepare("DELETE FROM session_tokens WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  return {
    token_hash: String(row.token_hash),
    user_id: String(row.user_id),
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
  };
}

export function deleteSessionToken(tokenHash: string): void {
  db.prepare("DELETE FROM session_tokens WHERE token_hash = ?").run(tokenHash);
}

export function deleteAllUserSessions(userId: string): void {
  db.prepare("DELETE FROM session_tokens WHERE user_id = ?").run(userId);
}

// ---- Settings ----
export function getDefaultSettings(ownerId: string): UserSettings {
  return {
    owner_id: ownerId,
    model_name: getSafeEnvModel(),
    max_steps: 35,
    step_timeout_ms: 20_000,
    task_timeout_ms: getEnvTaskTimeoutMs(),
    max_concurrent_sessions: 2,
    capture_screenshots: true,
    block_private_networks: true,
    require_approval_for_writes: true,
    retention_days: 30,
    updated_at: utcNowIso(),
  };
}

export function getUserSettings(ownerId: string): UserSettings {
  const row = db.prepare("SELECT * FROM user_settings WHERE owner_id = ?").get(ownerId) as Record<string, unknown> | undefined;
  if (!row) return getDefaultSettings(ownerId);
  const model = String(row.model_name || "");
  const safeModel = validateModelName(model).valid ? model : getSafeEnvModel();
  return {
    owner_id: String(row.owner_id),
    model_name: safeModel,
    max_steps: Number(row.max_steps),
    step_timeout_ms: Number(row.step_timeout_ms),
    task_timeout_ms: Number(row.task_timeout_ms),
    max_concurrent_sessions: Number(row.max_concurrent_sessions),
    capture_screenshots: Boolean(row.capture_screenshots),
    block_private_networks: Boolean(row.block_private_networks),
    require_approval_for_writes: Boolean(row.require_approval_for_writes),
    retention_days: Number(row.retention_days),
    updated_at: String(row.updated_at),
  };
}

export function updateUserSettings(
  ownerId: string,
  patch: Partial<Omit<UserSettings, "owner_id" | "updated_at">>
): UserSettings {
  const current = getUserSettings(ownerId);
  let nextModelName = current.model_name;
  if (typeof patch.model_name === "string" && patch.model_name.trim()) {
    const check = validateModelName(patch.model_name);
    if (!check.valid || !check.model) {
      throw new Error(check.error || "Invalid Gemini model name.");
    }
    nextModelName = check.model;
  }
  const next: UserSettings = {
    ...current,
    model_name: nextModelName,
    max_steps:
      typeof patch.max_steps === "number"
        ? Math.min(Math.max(Math.round(patch.max_steps), 3), 40)
        : current.max_steps,
    step_timeout_ms:
      typeof patch.step_timeout_ms === "number"
        ? Math.min(Math.max(Math.round(patch.step_timeout_ms), 5_000), 60_000)
        : current.step_timeout_ms,
    task_timeout_ms:
      typeof patch.task_timeout_ms === "number"
        ? clampTaskTimeoutMs(patch.task_timeout_ms)
        : current.task_timeout_ms,
    max_concurrent_sessions:
      typeof patch.max_concurrent_sessions === "number"
        ? Math.min(Math.max(Math.round(patch.max_concurrent_sessions), 1), 3)
        : current.max_concurrent_sessions,
    capture_screenshots:
      typeof patch.capture_screenshots === "boolean"
        ? patch.capture_screenshots
        : current.capture_screenshots,
    block_private_networks:
      typeof patch.block_private_networks === "boolean"
        ? patch.block_private_networks
        : current.block_private_networks,
    require_approval_for_writes:
      typeof patch.require_approval_for_writes === "boolean"
        ? patch.require_approval_for_writes
        : current.require_approval_for_writes,
    retention_days:
      typeof patch.retention_days === "number"
        ? Math.min(Math.max(Math.round(patch.retention_days), 1), 365)
        : current.retention_days,
    updated_at: utcNowIso(),
  };

  const stmt = db.prepare(`
    INSERT INTO user_settings (
      owner_id, model_name, max_steps, step_timeout_ms, task_timeout_ms,
      max_concurrent_sessions, capture_screenshots, block_private_networks,
      require_approval_for_writes, retention_days, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_id) DO UPDATE SET
      model_name = excluded.model_name,
      max_steps = excluded.max_steps,
      step_timeout_ms = excluded.step_timeout_ms,
      task_timeout_ms = excluded.task_timeout_ms,
      max_concurrent_sessions = excluded.max_concurrent_sessions,
      capture_screenshots = excluded.capture_screenshots,
      block_private_networks = excluded.block_private_networks,
      require_approval_for_writes = excluded.require_approval_for_writes,
      retention_days = excluded.retention_days,
      updated_at = excluded.updated_at
  `);
  stmt.run(
    next.owner_id,
    next.model_name,
    next.max_steps,
    next.step_timeout_ms,
    next.task_timeout_ms,
    next.max_concurrent_sessions,
    next.capture_screenshots ? 1 : 0,
    next.block_private_networks ? 1 : 0,
    next.require_approval_for_writes ? 1 : 0,
    next.retention_days,
    next.updated_at
  );
  return next;
}

// ---- Tasks ----
function deserializeTask(row: Record<string, unknown>): TaskRecord {
  const instruction = String(row.instruction);
  const rawShortTitle = row.short_title ? String(row.short_title).trim() : "";
  return {
    id: String(row.id),
    owner_id: String(row.owner_id),
    short_title: rawShortTitle || deriveShortTaskTitle(instruction),
    instruction,
    additional_instructions: parseAdditionalInstructions(row.additional_instructions_json),
    parent_task_id: row.parent_task_id ? String(row.parent_task_id) : null,
    attempt_number: row.attempt_number ? Number(row.attempt_number) : 1,
    attempt_history: row.attempt_history_json
      ? (JSON.parse(String(row.attempt_history_json)) as TaskAttemptRecord[])
      : [],
    assigned_tab: row.assigned_tab_json
      ? (JSON.parse(String(row.assigned_tab_json)) as TaskTabBinding)
      : null,
    playback_diagnostics: row.playback_diagnostics_json
      ? (JSON.parse(String(row.playback_diagnostics_json)) as PlaybackDiagnosticsRecord)
      : null,
    target_url: row.target_url ? String(row.target_url) : null,
    objective: row.objective ? String(row.objective) : null,
    status: row.status as TaskStatus,
    plan: row.plan_json ? (JSON.parse(String(row.plan_json)) as PlanItem[]) : [],
    current_step_index: Number(row.current_step_index ?? 0),
    current_url: row.current_url ? String(row.current_url) : null,
    session_id: row.session_id ? String(row.session_id) : null,
    browser_type: row.browser_type === "my_edge" ? ("my_edge" as TaskBrowserType) : ("managed" as TaskBrowserType),
    browser_session_id: row.browser_session_id ? String(row.browser_session_id) : null,
    browser_profile_id: row.browser_profile_id ? String(row.browser_profile_id) : null,
    execution_mode: row.execution_mode === "local" ? "local" : row.execution_mode === "cloud" ? "cloud" : undefined,
    browser_connection_status: row.browser_connection_status
      ? (String(row.browser_connection_status) as TaskBrowserConnectionStatus)
      : undefined,
    browser_status_message: row.browser_status_message ? String(row.browser_status_message) : null,
    browser_use_dedicated_fallback: Boolean(row.browser_use_dedicated_fallback),
    max_steps: Number(row.max_steps ?? 15),
    manual_takeover: Boolean(row.manual_takeover),
    created_at: String(row.created_at),
    started_at: row.started_at ? String(row.started_at) : null,
    completed_at: row.completed_at ? String(row.completed_at) : null,
    elapsed_ms: row.elapsed_ms !== null && row.elapsed_ms !== undefined ? Number(row.elapsed_ms) : null,
    task_timeout_ms: row.task_timeout_ms ? Number(row.task_timeout_ms) : getEnvTaskTimeoutMs(),
    approval_wait_ms: Number(row.approval_wait_ms ?? 0),
    model_name: row.model_name ? String(row.model_name) : null,
    extracted_records: row.extracted_records_json
      ? (JSON.parse(String(row.extracted_records_json)) as Array<Record<string, unknown>>)
      : [],
    report_json: row.report_json ? String(row.report_json) : null,
    report_ids: row.report_ids_json ? (JSON.parse(String(row.report_ids_json)) as string[]) : [],
    error_stage: row.error_stage ? String(row.error_stage) : null,
    error_message: row.error_message ? String(row.error_message) : null,
    logs: row.logs_json ? (JSON.parse(String(row.logs_json)) as string[]) : [],
    research_mode: row.research_mode ? (String(row.research_mode) as ResearchMode) : "general",
    requested_fields: row.requested_fields_json
      ? (JSON.parse(String(row.requested_fields_json)) as string[])
      : [],
    research_stats: row.research_stats_json
      ? (JSON.parse(String(row.research_stats_json)) as ResearchStats)
      : undefined,
    research_candidates: row.research_candidates_json
      ? (JSON.parse(String(row.research_candidates_json)) as ResearchCandidate[])
      : undefined,
    pending_decision: row.pending_decision_json ? JSON.parse(String(row.pending_decision_json)) : null,
    pending_intervention: row.pending_intervention_json
      ? (JSON.parse(String(row.pending_intervention_json)) as PendingIntervention)
      : null,
    intervention_history: row.intervention_history_json
      ? (JSON.parse(String(row.intervention_history_json)) as InterventionEvent[])
      : [],
    auth_handoff: row.auth_handoff_json
      ? (JSON.parse(String(row.auth_handoff_json)) as AuthHandoffState)
      : null,
    verification: row.verification_json
      ? (JSON.parse(String(row.verification_json)) as VerificationRecord)
      : null,
  };
}

export function createTask(params: {
  id: string;
  ownerId: string;
  instruction: string;
  shortTitle?: string | null;
  targetUrl?: string | null;
  maxSteps?: number;
  taskTimeoutMs?: number;
  modelName?: string | null;
  parentTaskId?: string | null;
  attemptNumber?: number;
  attemptHistory?: TaskRecord["attempt_history"];
  additionalInstructions?: AdditionalInstructionItem[];
  assignedTab?: TaskRecord["assigned_tab"];
  browserType?: TaskBrowserType;
  browserProfileId?: string | null;
  executionMode?: "cloud" | "local";
  browserConnectionStatus?: TaskBrowserConnectionStatus;
  browserStatusMessage?: string | null;
  browserUseDedicatedFallback?: boolean;
}): TaskRecord {
  const now = utcNowIso();
  const task: TaskRecord = {
    id: params.id,
    owner_id: params.ownerId,
    short_title:
      typeof params.shortTitle === "string" && params.shortTitle.trim()
        ? params.shortTitle.trim().slice(0, 120)
        : deriveShortTaskTitle(params.instruction),
    instruction: params.instruction,
    additional_instructions: Array.isArray(params.additionalInstructions)
      ? params.additionalInstructions
      : [],
    target_url: params.targetUrl ?? null,
    objective: null,
    status: "planning",
    plan: [],
    current_step_index: 0,
    current_url: params.targetUrl ?? null,
    session_id: null,
    max_steps: params.maxSteps ?? 15,
    manual_takeover: false,
    created_at: now,
    started_at: now,
    completed_at: null,
    elapsed_ms: null,
    task_timeout_ms: params.taskTimeoutMs ?? getEnvTaskTimeoutMs(),
    approval_wait_ms: 0,
    model_name: params.modelName ?? null,
    extracted_records: [],
    report_json: null,
    report_ids: [],
    error_stage: null,
    error_message: null,
    logs: [],
    pending_decision: null,
    pending_intervention: null,
    intervention_history: [],
    auth_handoff: null,
    verification: null,
    parent_task_id: params.parentTaskId ?? null,
    attempt_number: params.attemptNumber ?? 1,
    attempt_history: params.attemptHistory ?? [],
    assigned_tab: params.assignedTab ?? null,
    playback_diagnostics: null,
    browser_type: params.browserType === "my_edge" ? "my_edge" : "managed",
    browser_session_id: null,
    browser_profile_id: params.browserProfileId ?? null,
    execution_mode: params.executionMode,
    browser_connection_status: params.browserConnectionStatus ?? "pending",
    browser_status_message: params.browserStatusMessage ?? null,
    browser_use_dedicated_fallback: Boolean(params.browserUseDedicatedFallback),
  };

  createOrMigrateTask(task);
  return updateTask(
    task.id,
    {
      parent_task_id: params.parentTaskId ?? null,
      attempt_number: params.attemptNumber ?? 1,
      attempt_history: params.attemptHistory ?? [],
      assigned_tab: params.assignedTab ?? null,
      browser_type: task.browser_type,
      browser_profile_id: task.browser_profile_id,
      execution_mode: task.execution_mode,
      browser_connection_status: task.browser_connection_status,
      browser_status_message: task.browser_status_message,
      browser_use_dedicated_fallback: task.browser_use_dedicated_fallback,
    },
    true
  );
}

export function updateTask(
  taskId: string,
  patch: Partial<TaskRecord>,
  immediate = false
): TaskRecord {
  const existing = getTask(taskId);
  if (!existing) {
    throw new Error(`Task ${taskId} not found`);
  }

  // Guard against regression from terminal statuses
  if (
    TERMINAL_TASK_STATUSES.has(existing.status) &&
    patch.status &&
    !TERMINAL_TASK_STATUSES.has(patch.status)
  ) {
    console.warn(
      `[Z-Operator] Prevented task ${taskId} terminal status regression from ${existing.status} to ${patch.status}`
    );
    patch = { ...patch };
    delete patch.status;
  }

  const updated: TaskRecord = {
    ...existing,
    ...patch,
    short_title:
      patch.short_title !== undefined
        ? (typeof patch.short_title === "string" && patch.short_title.trim()
            ? patch.short_title.trim().slice(0, 120)
            : existing.short_title || deriveShortTaskTitle(existing.instruction))
        : existing.short_title || deriveShortTaskTitle(existing.instruction),
    additional_instructions:
      patch.additional_instructions !== undefined
        ? parseAdditionalInstructions(patch.additional_instructions)
        : existing.additional_instructions || [],
  };

  // Mandatory backend completion verification gate (rejects unverified transitions to COMPLETED)
  enforceTaskCompletionTransition(existing, updated);

  const stmt = db.prepare(`
    UPDATE tasks SET
      short_title = ?,
      instruction = ?,
      additional_instructions_json = ?,
      target_url = ?,
      objective = ?,
      status = ?,
      plan_json = ?,
      current_step_index = ?,
      current_url = ?,
      session_id = ?,
      max_steps = ?,
      manual_takeover = ?,
      started_at = ?,
      completed_at = ?,
      elapsed_ms = ?,
      task_timeout_ms = ?,
      approval_wait_ms = ?,
      model_name = ?,
      extracted_records_json = ?,
      report_json = ?,
      report_ids_json = ?,
      error_stage = ?,
      error_message = ?,
      logs_json = ?,
      research_mode = ?,
      requested_fields_json = ?,
      research_stats_json = ?,
      research_candidates_json = ?,
      pending_decision_json = ?,
      pending_intervention_json = ?,
      intervention_history_json = ?,
      verification_json = ?,
      parent_task_id = ?,
      attempt_number = ?,
      attempt_history_json = ?,
      assigned_tab_json = ?,
      playback_diagnostics_json = ?,
      auth_handoff_json = ?,
      browser_type = ?,
      browser_session_id = ?,
      browser_profile_id = ?,
      execution_mode = ?,
      browser_connection_status = ?,
      browser_status_message = ?,
      browser_use_dedicated_fallback = ?
    WHERE id = ?
  `);

  stmt.run(
    updated.short_title ?? null,
    updated.instruction,
    JSON.stringify(updated.additional_instructions || []),
    updated.target_url ?? null,
    updated.objective ?? null,
    updated.status,
    JSON.stringify(updated.plan || []),
    updated.current_step_index ?? 0,
    updated.current_url ?? null,
    updated.session_id ?? null,
    updated.max_steps ?? 15,
    updated.manual_takeover ? 1 : 0,
    updated.started_at ?? null,
    updated.completed_at ?? null,
    updated.elapsed_ms ?? null,
    updated.task_timeout_ms ?? getEnvTaskTimeoutMs(),
    updated.approval_wait_ms ?? 0,
    updated.model_name ?? null,
    JSON.stringify(updated.extracted_records || []),
    updated.report_json ?? null,
    JSON.stringify(updated.report_ids || []),
    updated.error_stage ?? null,
    updated.error_message ?? null,
    JSON.stringify(updated.logs || []),
    updated.research_mode ?? "general",
    JSON.stringify(updated.requested_fields || []),
    updated.research_stats ? JSON.stringify(updated.research_stats) : null,
    updated.research_candidates ? JSON.stringify(updated.research_candidates) : null,
    updated.pending_decision ? JSON.stringify(updated.pending_decision) : null,
    updated.pending_intervention ? JSON.stringify(updated.pending_intervention) : null,
    updated.intervention_history ? JSON.stringify(updated.intervention_history) : null,
    updated.verification ? JSON.stringify(updated.verification) : null,
    updated.parent_task_id ?? null,
    updated.attempt_number ?? 1,
    updated.attempt_history ? JSON.stringify(updated.attempt_history) : null,
    updated.assigned_tab ? JSON.stringify(updated.assigned_tab) : null,
    updated.playback_diagnostics ? JSON.stringify(updated.playback_diagnostics) : null,
    updated.auth_handoff ? JSON.stringify(updated.auth_handoff) : null,
    updated.browser_type === "my_edge" ? "my_edge" : "managed",
    updated.browser_session_id ?? null,
    updated.browser_profile_id ?? null,
    updated.execution_mode ?? null,
    updated.browser_connection_status ?? null,
    updated.browser_status_message ?? null,
    updated.browser_use_dedicated_fallback ? 1 : 0,
    taskId
  );

  return updated;
}

export function listTaskInstructions(
  taskId: string,
  ownerId: string
): AdditionalInstructionItem[] {
  const existing = getTask(taskId);
  if (!existing || existing.owner_id !== ownerId) return [];
  const rows = db
    .prepare(
      `SELECT seq, id, text, status, status_note, blocked_reason, client_request_id,
              attempt_number, created_at, queued_at, processed_at, applied_at
       FROM task_instructions
       WHERE task_id = ? AND owner_id = ?
       ORDER BY seq ASC`
    )
    .all(taskId, ownerId) as Array<Record<string, unknown>>;
  if (rows.length === 0 && Array.isArray(existing.additional_instructions) && existing.additional_instructions.length > 0) {
    return existing.additional_instructions;
  }
  return rows.map(rowToInstructionItem);
}

export function appendAdditionalInstruction(
  taskId: string,
  ownerId: string,
  text: string,
  options?: {
    status?: AdditionalInstructionStatus;
    statusNote?: string | null;
    blockedReason?: string | null;
    clientRequestId?: string | null;
  }
): { item: AdditionalInstructionItem; task: TaskRecord; duplicate?: boolean } | null {
  const existing = getTask(taskId);
  if (!existing || existing.owner_id !== ownerId) return null;
  const cleaned = String(text || "").trim().slice(0, 2000);
  if (!cleaned) return null;

  const clientReqId =
    typeof options?.clientRequestId === "string" && options.clientRequestId.trim()
      ? options.clientRequestId.trim().slice(0, 128)
      : null;

  // Idempotency guard against duplicate clicks, HTTP retries, and WS reconnects
  if (clientReqId) {
    const dupRow = db
      .prepare(
        `SELECT seq, id, text, status, status_note, blocked_reason, client_request_id,
                attempt_number, created_at, queued_at, processed_at, applied_at
         FROM task_instructions
         WHERE task_id = ? AND owner_id = ? AND client_request_id = ?`
      )
      .get(taskId, ownerId, clientReqId) as Record<string, unknown> | undefined;
    if (dupRow) {
      return {
        item: rowToInstructionItem(dupRow),
        task: existing,
        duplicate: true,
      };
    }
  }

  const now = utcNowIso();
  const id = crypto.randomUUID();
  const status: AdditionalInstructionStatus = options?.status ?? "received";
  const queuedAt = status === "queued" || status === "resuming" ? now : null;
  const attemptNumber = existing.attempt_number ?? 1;

  try {
    db.prepare(`
      INSERT INTO task_instructions (
        id, task_id, owner_id, client_request_id, text, status, status_note,
        blocked_reason, attempt_number, created_at, queued_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      taskId,
      ownerId,
      clientReqId,
      cleaned,
      status,
      options?.statusNote ?? null,
      options?.blockedReason ?? null,
      attemptNumber,
      now,
      queuedAt
    );
  } catch (err) {
    // Handle race condition where duplicate client_request_id arrived concurrently
    if (clientReqId) {
      const dupRow = db
        .prepare(
          `SELECT seq, id, text, status, status_note, blocked_reason, client_request_id,
                  attempt_number, created_at, queued_at, processed_at, applied_at
           FROM task_instructions
           WHERE task_id = ? AND owner_id = ? AND client_request_id = ?`
        )
        .get(taskId, ownerId, clientReqId) as Record<string, unknown> | undefined;
      if (dupRow) {
        return {
          item: rowToInstructionItem(dupRow),
          task: getTask(taskId) || existing,
          duplicate: true,
        };
      }
    }
    throw err;
  }

  const items = syncTaskInstructionsJson(taskId, ownerId);
  const insertedItem = items.find((i) => i.id === id) || {
    id,
    text: cleaned,
    created_at: now,
    status,
    status_note: options?.statusNote ?? null,
    blocked_reason: options?.blockedReason ?? null,
    client_request_id: clientReqId,
    queued_at: queuedAt,
    attempt_number: attemptNumber,
  };

  const nextLogs = [...(existing.logs || []), `[${now}] Additional user instruction: ${cleaned}`];
  if (nextLogs.length > 200) {
    nextLogs.splice(0, nextLogs.length - 200);
  }
  db.prepare("UPDATE tasks SET logs_json = ? WHERE id = ? AND owner_id = ?").run(
    JSON.stringify(nextLogs),
    taskId,
    ownerId
  );

  const updated = getTask(taskId)!;
  return { item: insertedItem, task: updated, duplicate: false };
}

export function updateAdditionalInstructionStatus(
  taskId: string,
  ownerId: string,
  itemId: string,
  status: AdditionalInstructionStatus,
  statusNote?: string | null,
  blockedReason?: string | null
): TaskRecord | null {
  const existing = getTask(taskId);
  if (!existing || existing.owner_id !== ownerId) return null;
  const now = utcNowIso();

  const row = db
    .prepare(
      "SELECT id, status_note, blocked_reason, queued_at, processed_at, applied_at FROM task_instructions WHERE id = ? AND task_id = ? AND owner_id = ?"
    )
    .get(itemId, taskId, ownerId) as Record<string, unknown> | undefined;

  if (row) {
    const nextNote = statusNote !== undefined ? statusNote : (row.status_note ? String(row.status_note) : null);
    const nextBlocked =
      blockedReason !== undefined
        ? blockedReason
        : status === "applied" || status === "processing" || status === "executing" || status === "resuming"
          ? null
          : row.blocked_reason
            ? String(row.blocked_reason)
            : null;
    const nextQueuedAt = row.queued_at ? String(row.queued_at) : status === "queued" ? now : null;
    const nextProcessedAt =
      status === "processing" || status === "executing" || status === "applied" || status === "blocked"
        ? now
        : row.processed_at
          ? String(row.processed_at)
          : null;
    const nextAppliedAt =
      status === "applied" ? now : row.applied_at ? String(row.applied_at) : null;

    db.prepare(`
      UPDATE task_instructions
      SET status = ?, status_note = ?, blocked_reason = ?, queued_at = ?, processed_at = ?, applied_at = ?
      WHERE id = ? AND task_id = ? AND owner_id = ?
    `).run(
      status,
      nextNote,
      nextBlocked,
      nextQueuedAt,
      nextProcessedAt,
      nextAppliedAt,
      itemId,
      taskId,
      ownerId
    );
    syncTaskInstructionsJson(taskId, ownerId);
    return getTask(taskId);
  }

  // Fallback for legacy instructions that only lived inside tasks.additional_instructions_json
  const nextList = (existing.additional_instructions || []).map((entry) =>
    entry.id === itemId
      ? {
          ...entry,
          status,
          status_note: statusNote !== undefined ? statusNote : entry.status_note ?? null,
          blocked_reason:
            blockedReason !== undefined
              ? blockedReason
              : status === "applied"
                ? null
                : entry.blocked_reason ?? null,
          queued_at: entry.queued_at ?? (status === "queued" ? now : null),
          processed_at:
            status === "processing" || status === "executing" || status === "applied" || status === "blocked"
              ? now
              : entry.processed_at ?? null,
          applied_at: status === "applied" ? now : entry.applied_at ?? null,
        }
      : entry
  );
  db.prepare(
    "UPDATE tasks SET additional_instructions_json = ? WHERE id = ? AND owner_id = ?"
  ).run(JSON.stringify(nextList), taskId, ownerId);
  return getTask(taskId);
}

export function appendTaskLog(taskId: string, line: string): void {
  const existing = getTask(taskId);
  if (!existing) return;
  existing.logs.push(`[${new Date().toISOString()}] ${line}`);
  if (existing.logs.length > 200) {
    existing.logs.shift();
  }
  db.prepare("UPDATE tasks SET logs_json = ? WHERE id = ?").run(
    JSON.stringify(existing.logs),
    taskId
  );
}

export function listTasksForOwner(ownerId: string): TaskRecord[] {
  const rows = db
    .prepare("SELECT * FROM tasks WHERE owner_id = ? ORDER BY created_at DESC")
    .all(ownerId) as Array<Record<string, unknown>>;
  return rows.map(deserializeTask);
}

export function getTask(taskId: string): TaskRecord | null {
  const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return deserializeTask(row);
}

export function deleteTaskForOwner(taskId: string, ownerId: string): boolean {
  const task = getTask(taskId);
  if (!task || task.owner_id !== ownerId) return false;

  // Clean files
  const reps = listReportsForTask(taskId);
  for (const rep of reps) {
    const filePath = path.join(REPORTS_DIR, rep.filename);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore unlink error
      }
    }
  }

  const taskShotDir = path.join(SCREENSHOTS_DIR, taskId);
  if (fs.existsSync(taskShotDir)) {
    try {
      fs.rmSync(taskShotDir, { recursive: true, force: true });
    } catch {
      // Ignore rm error
    }
  }

  // Deleting the task cascades to task_steps, approvals, reports due to foreign keys
  const res = db.prepare("DELETE FROM tasks WHERE id = ? AND owner_id = ?").run(taskId, ownerId);
  return res.changes > 0;
}

export function purgeOldTasks(ownerId: string, retentionDays: number): number {
  const cutoffMs = Date.now() - retentionDays * 86_400_000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const rows = db
    .prepare(
      `SELECT id FROM tasks
       WHERE owner_id = ?
         AND created_at < ?
         AND status NOT IN ('running', 'planning', 'resuming', 'waiting_for_approval', 'awaiting_decision')`
    )
    .all(ownerId, cutoffIso) as Array<{ id: string }>;

  let removed = 0;
  for (const r of rows) {
    if (deleteTaskForOwner(r.id, ownerId)) {
      removed++;
    }
  }
  return removed;
}

// ---- Steps ----
export function upsertStep(
  taskId: string,
  stepIndex: number,
  data: {
    action_type: ActionType;
    tool_name?: string;
    description: string;
    reason?: string | null;
    status: StepStatus;
    url?: string | null;
    screenshot_path?: string | null;
    duration_ms?: number | null;
    error?: string | null;
    observation_summary?: string | null;
  }
): StepRecord {
  const now = utcNowIso();
  const stmt = db.prepare(`
    INSERT INTO task_steps (
      task_id, step_index, action_type, tool_name, description, reason,
      status, url, screenshot_path, timestamp, duration_ms, error, observation_summary
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, step_index) DO UPDATE SET
      action_type = excluded.action_type,
      tool_name = coalesce(excluded.tool_name, task_steps.tool_name),
      description = excluded.description,
      reason = coalesce(excluded.reason, task_steps.reason),
      status = excluded.status,
      url = coalesce(excluded.url, task_steps.url),
      screenshot_path = coalesce(excluded.screenshot_path, task_steps.screenshot_path),
      timestamp = excluded.timestamp,
      duration_ms = coalesce(excluded.duration_ms, task_steps.duration_ms),
      error = excluded.error,
      observation_summary = coalesce(excluded.observation_summary, task_steps.observation_summary)
  `);

  stmt.run(
    taskId,
    stepIndex,
    data.action_type,
    data.tool_name ?? null,
    data.description,
    data.reason ?? null,
    data.status,
    data.url ?? null,
    data.screenshot_path ?? null,
    now,
    data.duration_ms ?? null,
    data.error ?? null,
    data.observation_summary ?? null
  );

  const row = db
    .prepare("SELECT * FROM task_steps WHERE task_id = ? AND step_index = ?")
    .get(taskId, stepIndex) as Record<string, unknown> | undefined;

  if (row) {
    return {
      step_index: Number(row.step_index),
      action_type: row.action_type as ActionType,
      tool_name: row.tool_name ? String(row.tool_name) : undefined,
      description: String(row.description),
      reason: row.reason ? String(row.reason) : null,
      status: row.status as StepStatus,
      url: row.url ? String(row.url) : null,
      screenshot_path: row.screenshot_path ? String(row.screenshot_path) : null,
      timestamp: String(row.timestamp),
      duration_ms:
        row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
      error: row.error ? String(row.error) : null,
      observation_summary: row.observation_summary ? String(row.observation_summary) : null,
    };
  }

  return {
    step_index: stepIndex,
    action_type: data.action_type,
    tool_name: data.tool_name,
    description: data.description,
    reason: data.reason ?? null,
    status: data.status,
    url: data.url ?? null,
    screenshot_path: data.screenshot_path ?? null,
    timestamp: now,
    duration_ms: data.duration_ms ?? null,
    error: data.error ?? null,
    observation_summary: data.observation_summary ?? null,
  };
}

export function listSteps(taskId: string): StepRecord[] {
  const rows = db
    .prepare("SELECT * FROM task_steps WHERE task_id = ? ORDER BY step_index ASC")
    .all(taskId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    step_index: Number(r.step_index),
    action_type: r.action_type as ActionType,
    tool_name: r.tool_name ? String(r.tool_name) : undefined,
    description: String(r.description),
    reason: r.reason ? String(r.reason) : null,
    status: r.status as StepStatus,
    url: r.url ? String(r.url) : null,
    screenshot_path: r.screenshot_path ? String(r.screenshot_path) : null,
    timestamp: String(r.timestamp),
    duration_ms: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
    error: r.error ? String(r.error) : null,
    observation_summary: r.observation_summary ? String(r.observation_summary) : null,
  }));
}

// ---- Task Screenshots Cache + Cloud Sync Metadata ----
const SCREENSHOT_FILENAME_RE = /^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp)$/i;

export function isValidScreenshotFilename(filename: string): boolean {
  const safeName = path.basename(filename);
  return Boolean(safeName && safeName === filename && SCREENSHOT_FILENAME_RE.test(safeName));
}

function inferMimeFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/png";
}

function parseStepIndexFromFilename(filename: string): number | null {
  const m = filename.match(/^(\d+)-/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 0 && n <= 500 ? n : null;
}

export function computeBufferSha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function saveTaskScreenshot(
  taskId: string,
  filename: string,
  data: Buffer,
  mimeType?: string,
  options?: {
    stepIndex?: number | null;
    sha256?: string | null;
    cloudStatus?: ScreenshotCloudStatus;
    cloudProvider?: string | null;
    cloudScreenshotId?: string | null;
    cloudChunkCount?: number | null;
    cloudUploadedAt?: string | null;
    cloudError?: string | null;
    createdAt?: string;
  }
): void {
  if (!taskId || !filename || !data || data.length === 0) return;
  if (!isValidScreenshotFilename(filename)) return;
  const resolvedMime = mimeType || inferMimeFromFilename(filename);
  const sha256 = options?.sha256 || computeBufferSha256(data);
  const stepIndex =
    typeof options?.stepIndex === "number"
      ? options.stepIndex
      : parseStepIndexFromFilename(filename);
  const cloudStatus: ScreenshotCloudStatus = options?.cloudStatus || "pending";
  const createdAt = options?.createdAt || utcNowIso();

  try {
    db.prepare(`
      INSERT INTO task_screenshots (
        task_id, filename, step_index, mime_type, data, size_bytes, sha256,
        cloud_status, cloud_provider, cloud_screenshot_id, cloud_chunk_count,
        cloud_uploaded_at, cloud_error, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id, filename) DO UPDATE SET
        step_index = coalesce(excluded.step_index, task_screenshots.step_index),
        mime_type = excluded.mime_type,
        data = excluded.data,
        size_bytes = excluded.size_bytes,
        sha256 = excluded.sha256,
        cloud_status = CASE
          WHEN task_screenshots.sha256 = excluded.sha256 AND task_screenshots.cloud_status = 'synced' THEN 'synced'
          ELSE excluded.cloud_status
        END,
        cloud_provider = coalesce(excluded.cloud_provider, task_screenshots.cloud_provider),
        cloud_screenshot_id = coalesce(excluded.cloud_screenshot_id, task_screenshots.cloud_screenshot_id),
        cloud_chunk_count = coalesce(excluded.cloud_chunk_count, task_screenshots.cloud_chunk_count),
        cloud_uploaded_at = coalesce(excluded.cloud_uploaded_at, task_screenshots.cloud_uploaded_at),
        cloud_error = excluded.cloud_error
    `).run(
      taskId,
      filename,
      stepIndex,
      resolvedMime,
      data,
      data.length,
      sha256,
      cloudStatus,
      options?.cloudProvider ?? null,
      options?.cloudScreenshotId ?? null,
      options?.cloudChunkCount ?? null,
      options?.cloudUploadedAt ?? null,
      options?.cloudError ?? null,
      createdAt
    );
  } catch (err) {
    console.warn(
      `[store] Failed to persist screenshot ${taskId}/${filename} in SQLite:`,
      err instanceof Error ? err.message : err
    );
  }
}

export const QUOTA_PAUSED_BANNER_MESSAGE =
  "Cloud synchronization paused — Firestore daily quota exhausted. All screenshots are safely retained locally.";

export function getScreenshotSyncState(ownerId: string): ScreenshotSyncQueueState {
  const row = db
    .prepare(
      `SELECT paused, error_category, pause_reason, paused_at, resume_after, last_error
       FROM screenshot_sync_state WHERE owner_id = ?`
    )
    .get(ownerId) as Record<string, unknown> | undefined;
  if (!row) {
    return {
      paused: false,
      error_category: null,
      pause_reason: null,
      paused_at: null,
      resume_after: null,
      last_error: null,
      paused_message: null,
    };
  }
  const paused = Boolean(row.paused);
  const errorCategory = row.error_category ? (String(row.error_category) as ScreenshotErrorCategory) : null;
  const pauseReason = row.pause_reason ? String(row.pause_reason) : null;
  return {
    paused,
    error_category: errorCategory,
    pause_reason: pauseReason,
    paused_at: row.paused_at ? String(row.paused_at) : null,
    resume_after: row.resume_after ? String(row.resume_after) : null,
    last_error: row.last_error ? String(row.last_error) : null,
    paused_message:
      paused && errorCategory === "daily_quota_exhausted"
        ? QUOTA_PAUSED_BANNER_MESSAGE
        : paused
          ? pauseReason || "Cloud synchronization paused. All screenshots are safely retained locally."
          : null,
  };
}

export function setScreenshotSyncState(
  ownerId: string,
  patch: {
    paused: boolean;
    errorCategory?: ScreenshotErrorCategory | null;
    pauseReason?: string | null;
    pausedAt?: string | null;
    resumeAfter?: string | null;
    lastError?: string | null;
  }
): ScreenshotSyncQueueState {
  const now = utcNowIso();
  db.prepare(`
    INSERT INTO screenshot_sync_state (
      owner_id, paused, error_category, pause_reason, paused_at, resume_after, last_error, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_id) DO UPDATE SET
      paused = excluded.paused,
      error_category = excluded.error_category,
      pause_reason = excluded.pause_reason,
      paused_at = excluded.paused_at,
      resume_after = excluded.resume_after,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `).run(
    ownerId,
    patch.paused ? 1 : 0,
    patch.errorCategory ?? null,
    patch.pauseReason ?? null,
    patch.paused ? patch.pausedAt ?? now : null,
    patch.paused ? patch.resumeAfter ?? null : null,
    patch.lastError ?? null,
    now
  );
  return getScreenshotSyncState(ownerId);
}

export function clearScreenshotSyncState(ownerId: string): ScreenshotSyncQueueState {
  return setScreenshotSyncState(ownerId, {
    paused: false,
    errorCategory: null,
    pauseReason: null,
    pausedAt: null,
    resumeAfter: null,
    lastError: null,
  });
}

export function resetStuckUploadingScreenshots(): number {
  const res = db
    .prepare(
      "UPDATE task_screenshots SET cloud_status = 'pending' WHERE cloud_status = 'uploading'"
    )
    .run();
  return Number(res.changes || 0);
}

export function findSyncedScreenshotBySha256(
  ownerId: string,
  sha256: string,
  excludeTaskId?: string,
  excludeFilename?: string
): {
  task_id: string;
  filename: string;
  cloud_screenshot_id: string | null;
  cloud_chunk_count: number | null;
  cloud_uploaded_at: string | null;
} | null {
  if (!ownerId || !sha256) return null;
  const row = db
    .prepare(
      `SELECT ts.task_id, ts.filename, ts.cloud_screenshot_id, ts.cloud_chunk_count, ts.cloud_uploaded_at
       FROM task_screenshots ts
       JOIN tasks t ON t.id = ts.task_id
       WHERE t.owner_id = ?
         AND ts.sha256 = ?
         AND ts.cloud_status = 'synced'
         AND NOT (ts.task_id = ? AND ts.filename = ?)
       ORDER BY ts.cloud_uploaded_at DESC
       LIMIT 1`
    )
    .get(ownerId, sha256, excludeTaskId || "", excludeFilename || "") as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return {
    task_id: String(row.task_id),
    filename: String(row.filename),
    cloud_screenshot_id: row.cloud_screenshot_id ? String(row.cloud_screenshot_id) : null,
    cloud_chunk_count:
      row.cloud_chunk_count !== null && row.cloud_chunk_count !== undefined
        ? Number(row.cloud_chunk_count)
        : null,
    cloud_uploaded_at: row.cloud_uploaded_at ? String(row.cloud_uploaded_at) : null,
  };
}

export function updateTaskScreenshotCloudState(
  taskId: string,
  filename: string,
  patch: {
    cloudStatus: ScreenshotCloudStatus;
    cloudProvider?: string | null;
    cloudScreenshotId?: string | null;
    cloudChunkCount?: number | null;
    cloudUploadedAt?: string | null;
    cloudError?: string | null;
    sha256?: string | null;
    errorCategory?: ScreenshotErrorCategory | null;
    retryCount?: number | null;
    nextRetryAt?: string | null;
    lastAttemptAt?: string | null;
    duplicateOf?: string | null;
    verifiedAt?: string | null;
  }
): void {
  if (!taskId || !isValidScreenshotFilename(filename)) return;
  db.prepare(`
    UPDATE task_screenshots
    SET cloud_status = ?,
        cloud_provider = coalesce(?, cloud_provider),
        cloud_screenshot_id = coalesce(?, cloud_screenshot_id),
        cloud_chunk_count = coalesce(?, cloud_chunk_count),
        cloud_uploaded_at = coalesce(?, cloud_uploaded_at),
        cloud_error = ?,
        sha256 = coalesce(?, sha256),
        error_category = ?,
        retry_count = coalesce(?, retry_count),
        next_retry_at = ?,
        last_attempt_at = coalesce(?, last_attempt_at),
        duplicate_of = coalesce(?, duplicate_of),
        verified_at = coalesce(?, verified_at)
    WHERE task_id = ? AND filename = ?
  `).run(
    patch.cloudStatus,
    patch.cloudProvider ?? null,
    patch.cloudScreenshotId ?? null,
    patch.cloudChunkCount ?? null,
    patch.cloudUploadedAt ?? null,
    patch.cloudError ?? null,
    patch.sha256 ?? null,
    patch.errorCategory ?? null,
    patch.retryCount ?? null,
    patch.nextRetryAt ?? null,
    patch.lastAttemptAt ?? null,
    patch.duplicateOf ?? null,
    patch.verifiedAt ?? null,
    taskId,
    filename
  );
}

export function getTaskScreenshot(
  taskId: string,
  filename: string
): {
  data: Buffer;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  step_index: number | null;
  cloud_status: ScreenshotCloudStatus;
  cloud_screenshot_id: string | null;
  cloud_chunk_count: number | null;
  cloud_uploaded_at: string | null;
  cloud_error: string | null;
  error_category: ScreenshotErrorCategory | null;
  retry_count: number;
  next_retry_at: string | null;
  duplicate_of: string | null;
  verified_at: string | null;
  created_at: string;
} | null {
  if (!isValidScreenshotFilename(filename)) {
    return null;
  }
  const row = db
    .prepare(
      `SELECT data, mime_type, size_bytes, sha256, step_index, cloud_status,
              cloud_screenshot_id, cloud_chunk_count, cloud_uploaded_at, cloud_error,
              error_category, retry_count, next_retry_at, duplicate_of, verified_at, created_at
       FROM task_screenshots WHERE task_id = ? AND filename = ?`
    )
    .get(taskId, filename) as Record<string, unknown> | undefined;
  if (!row || !row.data) return null;
  const buf = Buffer.isBuffer(row.data)
    ? row.data
    : Buffer.from(row.data as Uint8Array);
  if (buf.length === 0) return null;
  const sha = row.sha256 ? String(row.sha256) : computeBufferSha256(buf);
  return {
    data: buf,
    mime_type: row.mime_type ? String(row.mime_type) : inferMimeFromFilename(filename),
    size_bytes: Number(row.size_bytes || buf.length),
    sha256: sha,
    step_index:
      row.step_index !== null && row.step_index !== undefined ? Number(row.step_index) : null,
    cloud_status: (row.cloud_status ? String(row.cloud_status) : "pending") as ScreenshotCloudStatus,
    cloud_screenshot_id: row.cloud_screenshot_id ? String(row.cloud_screenshot_id) : null,
    cloud_chunk_count:
      row.cloud_chunk_count !== null && row.cloud_chunk_count !== undefined
        ? Number(row.cloud_chunk_count)
        : null,
    cloud_uploaded_at: row.cloud_uploaded_at ? String(row.cloud_uploaded_at) : null,
    cloud_error: row.cloud_error ? String(row.cloud_error) : null,
    error_category: row.error_category ? (String(row.error_category) as ScreenshotErrorCategory) : null,
    retry_count: Number(row.retry_count || 0),
    next_retry_at: row.next_retry_at ? String(row.next_retry_at) : null,
    duplicate_of: row.duplicate_of ? String(row.duplicate_of) : null,
    verified_at: row.verified_at ? String(row.verified_at) : null,
    created_at: String(row.created_at),
  };
}

export function listTaskScreenshotsForTask(taskId: string): TaskScreenshotMeta[] {
  const rows = db
    .prepare(
      `SELECT task_id, filename, step_index, mime_type, size_bytes, sha256,
              cloud_status, cloud_provider, cloud_screenshot_id, cloud_chunk_count,
              cloud_uploaded_at, cloud_error, error_category, retry_count,
              next_retry_at, duplicate_of, verified_at, created_at
       FROM task_screenshots WHERE task_id = ? ORDER BY COALESCE(step_index, 999999) ASC, created_at ASC`
    )
    .all(taskId) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    task_id: String(r.task_id),
    filename: String(r.filename),
    step_index:
      r.step_index !== null && r.step_index !== undefined ? Number(r.step_index) : null,
    mime_type: r.mime_type ? String(r.mime_type) : inferMimeFromFilename(String(r.filename)),
    size_bytes: Number(r.size_bytes || 0),
    sha256: r.sha256 ? String(r.sha256) : null,
    cloud_status: (r.cloud_status ? String(r.cloud_status) : "pending") as ScreenshotCloudStatus,
    cloud_provider: r.cloud_provider ? String(r.cloud_provider) : null,
    cloud_screenshot_id: r.cloud_screenshot_id ? String(r.cloud_screenshot_id) : null,
    cloud_chunk_count:
      r.cloud_chunk_count !== null && r.cloud_chunk_count !== undefined
        ? Number(r.cloud_chunk_count)
        : null,
    cloud_uploaded_at: r.cloud_uploaded_at ? String(r.cloud_uploaded_at) : null,
    cloud_error: r.cloud_error ? String(r.cloud_error) : null,
    error_category: r.error_category ? (String(r.error_category) as ScreenshotErrorCategory) : null,
    retry_count: Number(r.retry_count || 0),
    next_retry_at: r.next_retry_at ? String(r.next_retry_at) : null,
    duplicate_of: r.duplicate_of ? String(r.duplicate_of) : null,
    verified_at: r.verified_at ? String(r.verified_at) : null,
    created_at: String(r.created_at),
    has_local_cache: true,
  }));
}

export function listOwnerScreenshotsForMigration(
  ownerId: string,
  includeSynced = false
): Array<{
  task_id: string;
  filename: string;
  step_index: number | null;
  mime_type: string;
  data: Buffer;
  size_bytes: number;
  sha256: string;
  cloud_status: ScreenshotCloudStatus;
  error_category: ScreenshotErrorCategory | null;
  retry_count: number;
  next_retry_at: string | null;
  created_at: string;
}> {
  const sql = includeSynced
    ? `SELECT ts.task_id, ts.filename, ts.step_index, ts.mime_type, ts.data, ts.size_bytes, ts.sha256,
              ts.cloud_status, ts.error_category, ts.retry_count, ts.next_retry_at, ts.created_at
       FROM task_screenshots ts
       JOIN tasks t ON t.id = ts.task_id
       WHERE t.owner_id = ?
       ORDER BY ts.created_at ASC`
    : `SELECT ts.task_id, ts.filename, ts.step_index, ts.mime_type, ts.data, ts.size_bytes, ts.sha256,
              ts.cloud_status, ts.error_category, ts.retry_count, ts.next_retry_at, ts.created_at
       FROM task_screenshots ts
       JOIN tasks t ON t.id = ts.task_id
       WHERE t.owner_id = ? AND ts.cloud_status != 'synced'
       ORDER BY ts.created_at ASC`;

  const rows = db.prepare(sql).all(ownerId) as Array<Record<string, unknown>>;
  const results: Array<{
    task_id: string;
    filename: string;
    step_index: number | null;
    mime_type: string;
    data: Buffer;
    size_bytes: number;
    sha256: string;
    cloud_status: ScreenshotCloudStatus;
    error_category: ScreenshotErrorCategory | null;
    retry_count: number;
    next_retry_at: string | null;
    created_at: string;
  }> = [];

  for (const r of rows) {
    if (!r.data) continue;
    const buf = Buffer.isBuffer(r.data)
      ? r.data
      : Buffer.from(r.data as Uint8Array);
    if (buf.length === 0) continue;
    const filename = String(r.filename);
    results.push({
      task_id: String(r.task_id),
      filename,
      step_index:
        r.step_index !== null && r.step_index !== undefined
          ? Number(r.step_index)
          : parseStepIndexFromFilename(filename),
      mime_type: r.mime_type ? String(r.mime_type) : inferMimeFromFilename(filename),
      data: buf,
      size_bytes: Number(r.size_bytes || buf.length),
      sha256: r.sha256 ? String(r.sha256) : computeBufferSha256(buf),
      cloud_status: (r.cloud_status ? String(r.cloud_status) : "pending") as ScreenshotCloudStatus,
      error_category: r.error_category ? (String(r.error_category) as ScreenshotErrorCategory) : null,
      retry_count: Number(r.retry_count || 0),
      next_retry_at: r.next_retry_at ? String(r.next_retry_at) : null,
      created_at: String(r.created_at),
    });
  }
  return results;
}

export function listOwnersWithPendingScreenshots(): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT t.owner_id
       FROM task_screenshots ts
       JOIN tasks t ON t.id = ts.task_id
       WHERE ts.cloud_status IN ('pending', 'failed', 'quota_exceeded', 'local_only')`
    )
    .all() as Array<{ owner_id: string }>;
  return rows.map((r) => String(r.owner_id)).filter(Boolean);
}

export function getScreenshotSyncSummaryForOwner(ownerId: string): {
  total: number;
  synced: number;
  pending: number;
  uploading: number;
  failed: number;
  quota_exceeded: number;
  local_only: number;
  total_bytes: number;
  queue_state: ScreenshotSyncQueueState;
  recent_errors: Array<{
    task_id: string;
    filename: string;
    cloud_status: string;
    error_category: string | null;
    cloud_error: string;
  }>;
} {
  const rows = db
    .prepare(
      `SELECT ts.task_id, ts.filename, ts.size_bytes, ts.cloud_status, ts.error_category, ts.cloud_error
       FROM task_screenshots ts
       JOIN tasks t ON t.id = ts.task_id
       WHERE t.owner_id = ?
       ORDER BY ts.created_at DESC`
    )
    .all(ownerId) as Array<Record<string, unknown>>;

  const queueState = getScreenshotSyncState(ownerId);

  const summary = {
    total: rows.length,
    synced: 0,
    pending: 0,
    uploading: 0,
    failed: 0,
    quota_exceeded: 0,
    local_only: 0,
    total_bytes: 0,
    queue_state: queueState,
    recent_errors: [] as Array<{
      task_id: string;
      filename: string;
      cloud_status: string;
      error_category: string | null;
      cloud_error: string;
    }>,
  };

  for (const r of rows) {
    summary.total_bytes += Number(r.size_bytes || 0);
    const status = String(r.cloud_status || "pending");
    if (status === "synced") summary.synced++;
    else if (status === "uploading") summary.uploading++;
    else if (status === "failed") summary.failed++;
    else if (status === "quota_exceeded") summary.quota_exceeded++;
    else if (status === "local_only") summary.local_only++;
    else summary.pending++;

    if (
      r.cloud_error &&
      (status === "failed" || status === "quota_exceeded") &&
      summary.recent_errors.length < 5
    ) {
      summary.recent_errors.push({
        task_id: String(r.task_id),
        filename: String(r.filename),
        cloud_status: status,
        error_category: r.error_category ? String(r.error_category) : null,
        cloud_error: String(r.cloud_error),
      });
    }
  }
  return summary;
}

function backfillDiskScreenshotsIntoSqlite(): void {
  try {
    if (fs.existsSync(SCREENSHOTS_DIR)) {
      const validTaskIds = new Set(
        (db.prepare("SELECT id FROM tasks").all() as Array<{ id: string }>).map((r) => r.id)
      );
      const insertStmt = db.prepare(`
        INSERT OR IGNORE INTO task_screenshots (
          task_id, filename, step_index, mime_type, data, size_bytes, sha256,
          cloud_status, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `);
      for (const entry of fs.readdirSync(SCREENSHOTS_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory() || !validTaskIds.has(entry.name)) continue;
        const taskDir = path.join(SCREENSHOTS_DIR, entry.name);
        for (const file of fs.readdirSync(taskDir)) {
          if (!isValidScreenshotFilename(file)) continue;
          const fullPath = path.join(taskDir, file);
          try {
            const stat = fs.statSync(fullPath);
            if (!stat.isFile() || stat.size === 0) continue;
            const buf = fs.readFileSync(fullPath);
            const sha = computeBufferSha256(buf);
            insertStmt.run(
              entry.name,
              file,
              parseStepIndexFromFilename(file),
              inferMimeFromFilename(file),
              buf,
              buf.length,
              sha,
              stat.mtime.toISOString()
            );
          } catch {
            // Skip unreadable screenshot file
          }
        }
      }
    }

    // Backfill sha256 on any pre-migration SQLite rows that lack a checksum
    const missingShaRows = db
      .prepare("SELECT task_id, filename, data FROM task_screenshots WHERE sha256 IS NULL")
      .all() as Array<{ task_id: string; filename: string; data: Uint8Array | Buffer }>;
    const updSha = db.prepare(
      "UPDATE task_screenshots SET sha256 = ?, step_index = coalesce(step_index, ?) WHERE task_id = ? AND filename = ?"
    );
    for (const r of missingShaRows) {
      const buf = Buffer.isBuffer(r.data) ? r.data : Buffer.from(r.data);
      updSha.run(
        computeBufferSha256(buf),
        parseStepIndexFromFilename(r.filename),
        r.task_id,
        r.filename
      );
    }
  } catch (err) {
    console.warn(
      "[store] Screenshot backfill skipped:",
      err instanceof Error ? err.message : err
    );
  }
}

backfillDiskScreenshotsIntoSqlite();

// ---- Approvals ----
export function createApproval(approval: ApprovalRecord): ApprovalRecord {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO approvals (
      id, task_id, owner_id, step_index, tool_name, action_type, target_url,
      description, details_json, rationale, status, reason, screenshot_path,
      created_at, decided_at, wait_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    approval.id,
    approval.task_id,
    approval.owner_id,
    approval.step_index,
    approval.tool_name,
    approval.action_type,
    approval.target_url,
    approval.description,
    JSON.stringify(approval.details || {}),
    approval.rationale,
    approval.status,
    approval.reason ?? null,
    approval.screenshot_path ?? null,
    approval.created_at || utcNowIso(),
    approval.decided_at ?? null,
    approval.wait_ms ?? null
  );
  return { ...approval };
}

export function updateApproval(
  approvalId: string,
  patch: Partial<Pick<ApprovalRecord, "status" | "reason" | "decided_at" | "wait_ms">>
): ApprovalRecord | null {
  const current = getApproval(approvalId);
  if (!current) return null;
  const updated = { ...current, ...patch };
  db.prepare(
    "UPDATE approvals SET status = ?, reason = ?, decided_at = ?, wait_ms = ? WHERE id = ?"
  ).run(
    updated.status,
    updated.reason ?? null,
    updated.decided_at ?? null,
    updated.wait_ms ?? null,
    approvalId
  );
  return updated;
}

function deserializeApproval(r: Record<string, unknown>): ApprovalRecord {
  return {
    id: String(r.id),
    task_id: String(r.task_id),
    owner_id: String(r.owner_id),
    step_index: Number(r.step_index),
    tool_name: String(r.tool_name),
    action_type: r.action_type as ActionType,
    target_url: String(r.target_url),
    description: String(r.description),
    details: r.details_json ? (JSON.parse(String(r.details_json)) as Record<string, unknown>) : {},
    rationale: String(r.rationale),
    status: r.status as "pending" | "approved" | "rejected",
    reason: r.reason ? String(r.reason) : null,
    screenshot_path: r.screenshot_path ? String(r.screenshot_path) : null,
    created_at: String(r.created_at),
    decided_at: r.decided_at ? String(r.decided_at) : null,
    wait_ms: r.wait_ms !== null && r.wait_ms !== undefined ? Number(r.wait_ms) : null,
  };
}

export function listApprovalsForOwner(ownerId: string): ApprovalRecord[] {
  const rows = db
    .prepare("SELECT * FROM approvals WHERE owner_id = ? ORDER BY created_at DESC")
    .all(ownerId) as Array<Record<string, unknown>>;
  return rows.map(deserializeApproval);
}

export function listApprovalsForTask(taskId: string): ApprovalRecord[] {
  const rows = db
    .prepare("SELECT * FROM approvals WHERE task_id = ? ORDER BY step_index ASC")
    .all(taskId) as Array<Record<string, unknown>>;
  return rows.map(deserializeApproval);
}

export function getApproval(approvalId: string): ApprovalRecord | null {
  const row = db.prepare("SELECT * FROM approvals WHERE id = ?").get(approvalId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return deserializeApproval(row);
}

// ---- Reports ----
function deserializeReport(r: Record<string, unknown>): ReportFileRecord {
  return {
    id: String(r.id),
    task_id: String(r.task_id),
    owner_id: String(r.owner_id),
    format: r.format as "csv" | "xlsx" | "json",
    filename: String(r.filename),
    source_url: r.source_url ? String(r.source_url) : null,
    record_count: Number(r.record_count ?? 0),
    size_bytes: Number(r.size_bytes ?? 0),
    created_at: String(r.created_at),
    download_count: Number(r.download_count ?? 0),
    last_downloaded_at: r.last_downloaded_at ? String(r.last_downloaded_at) : null,
    report_data_json: r.report_data_json ? String(r.report_data_json) : null,
  };
}

export function saveReportRecord(report: ReportFileRecord): ReportFileRecord {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO reports (
      id, task_id, owner_id, format, filename, source_url, record_count,
      size_bytes, created_at, download_count, last_downloaded_at, report_data_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    report.id,
    report.task_id,
    report.owner_id,
    report.format,
    report.filename,
    report.source_url ?? null,
    report.record_count ?? 0,
    report.size_bytes ?? 0,
    report.created_at || utcNowIso(),
    report.download_count ?? 0,
    report.last_downloaded_at ?? null,
    report.report_data_json ?? null
  );
  return { ...report };
}

export function listReportsForOwner(ownerId: string): ReportFileRecord[] {
  const rows = db
    .prepare("SELECT * FROM reports WHERE owner_id = ? ORDER BY created_at DESC")
    .all(ownerId) as Array<Record<string, unknown>>;
  return rows.map(deserializeReport);
}

export function listReportsForTask(taskId: string): ReportFileRecord[] {
  const rows = db
    .prepare("SELECT * FROM reports WHERE task_id = ? ORDER BY created_at DESC")
    .all(taskId) as Array<Record<string, unknown>>;
  return rows.map(deserializeReport);
}

export function getReportRecord(reportId: string): ReportFileRecord | null {
  const row = db.prepare("SELECT * FROM reports WHERE id = ?").get(reportId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return deserializeReport(row);
}

export function incrementReportDownload(reportId: string): void {
  const now = utcNowIso();
  db.prepare(
    "UPDATE reports SET download_count = download_count + 1, last_downloaded_at = ? WHERE id = ?"
  ).run(now, reportId);
}

// ---- Integrations ----
function deserializeIntegration(r: Record<string, unknown>): IntegrationConfig {
  return {
    id: String(r.id),
    owner_id: String(r.owner_id),
    name: String(r.name),
    base_url: String(r.base_url),
    description: String(r.description),
    auth_type: r.auth_type as "none" | "form_login" | "header_token" | "manual_session",
    auth_notes: String(r.auth_notes),
    status: r.status as "configured" | "unverified" | "reachable" | "unreachable",
    last_checked_at: r.last_checked_at ? String(r.last_checked_at) : null,
    created_at: String(r.created_at),
  };
}

export function listIntegrationsForOwner(ownerId: string): IntegrationConfig[] {
  const rows = db
    .prepare("SELECT * FROM integrations WHERE owner_id = ? ORDER BY created_at DESC")
    .all(ownerId) as Array<Record<string, unknown>>;
  return rows.map(deserializeIntegration);
}

export function getIntegration(id: string): IntegrationConfig | null {
  const row = db.prepare("SELECT * FROM integrations WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return deserializeIntegration(row);
}

export function saveIntegration(config: IntegrationConfig): IntegrationConfig {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO integrations (
      id, owner_id, name, base_url, description, auth_type, auth_notes,
      status, last_checked_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    config.id,
    config.owner_id,
    config.name,
    config.base_url,
    config.description,
    config.auth_type,
    config.auth_notes,
    config.status,
    config.last_checked_at ?? null,
    config.created_at || utcNowIso()
  );
  return { ...config };
}

export function deleteIntegrationForOwner(id: string, ownerId: string): boolean {
  const res = db
    .prepare("DELETE FROM integrations WHERE id = ? AND owner_id = ?")
    .run(id, ownerId);
  return res.changes > 0;
}

// ---- Demo CRM Records ----
export function getCrmRecords(): CrmRecord[] {
  const rows = db.prepare("SELECT * FROM crm_records ORDER BY id ASC").all() as Array<
    Record<string, unknown>
  >;
  return rows.map((r) => ({
    Name: String(r.name),
    Email: String(r.email),
    Enquiry: String(r.enquiry),
    Status: String(r.status || "Pending"),
    Timestamp: String(r.timestamp),
  }));
}

export function addCrmRecord(input: {
  Name: string;
  Email: string;
  Enquiry: string;
  Status?: string;
  Timestamp?: string;
}): CrmRecord {
  const rec: CrmRecord = {
    Name: input.Name.trim(),
    Email: input.Email.trim(),
    Enquiry: input.Enquiry.trim(),
    Status: input.Status?.trim() || "Pending",
    Timestamp: input.Timestamp || formatCrmTimestamp(),
  };
  db.prepare(
    "INSERT INTO crm_records (name, email, enquiry, status, timestamp) VALUES (?, ?, ?, ?, ?)"
  ).run(rec.Name, rec.Email, rec.Enquiry, rec.Status || "Pending", rec.Timestamp);
  return rec;
}

// ---- Cloud Sync Non-Destructive Idempotent Import Helpers ----
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function importTaskIfMissingOrNewer(
  ownerId: string,
  incoming: Partial<TaskRecord> & { id: string; instruction: string; created_at: string }
): "inserted" | "updated" | "skipped" {
  if (!SAFE_ID_RE.test(incoming.id)) return "skipped";
  const existing = getTask(incoming.id);
  if (existing && existing.owner_id !== ownerId) {
    // Never overwrite or hijack another user's task
    return "skipped";
  }

  const validStatuses = new Set<TaskStatus>([
    "planning",
    "running",
    "waiting_for_approval",
    "awaiting_decision",
    "needs_user_action",
    "paused",
    "resuming",
    "completed",
    "partial",
    "blocked",
    "failed",
    "cancelled",
  ]);
  let safeStatus: TaskStatus = validStatuses.has(incoming.status as TaskStatus)
    ? (incoming.status as TaskStatus)
    : "partial";

  // Never trust an imported "completed" claim without backend-shaped passed verification evidence
  if (safeStatus === "completed") {
    const v = incoming.verification;
    const hasEvidence =
      Boolean(v?.browser_evidence?.length) || Boolean(v?.evidence?.length);
    const hasIncomplete = Array.isArray(v?.incomplete_requirements) && v.incomplete_requirements.length > 0;
    if (!v || v.passed !== true || !hasEvidence || hasIncomplete) {
      safeStatus = "partial";
    }
  }

  if (!existing) {
    const shortTitle =
      typeof incoming.short_title === "string" && incoming.short_title.trim()
        ? incoming.short_title.trim().slice(0, 120)
        : deriveShortTaskTitle(String(incoming.instruction));
    const stmt = db.prepare(`
      INSERT INTO tasks (
        id, owner_id, short_title, instruction, additional_instructions_json, target_url, objective, status, plan_json,
        current_step_index, current_url, session_id, max_steps, manual_takeover,
        created_at, started_at, completed_at, elapsed_ms, task_timeout_ms,
        approval_wait_ms, model_name, extracted_records_json, report_json,
        report_ids_json, error_stage, error_message, logs_json, research_mode,
        requested_fields_json, research_stats_json, research_candidates_json,
        pending_decision_json, pending_intervention_json, intervention_history_json, verification_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?
      )
    `);
    stmt.run(
      incoming.id,
      ownerId,
      shortTitle,
      String(incoming.instruction).slice(0, 4000),
      JSON.stringify(parseAdditionalInstructions(incoming.additional_instructions)),
      incoming.target_url ? String(incoming.target_url).slice(0, 2048) : null,
      incoming.objective ? String(incoming.objective).slice(0, 2000) : null,
      // Normalize non-terminal active statuses from cloud on import because no live browser session exists here
      TERMINAL_TASK_STATUSES.has(safeStatus) ? safeStatus : "needs_user_action",
      JSON.stringify(Array.isArray(incoming.plan) ? incoming.plan : []),
      Number(incoming.current_step_index ?? 0),
      incoming.current_url ? String(incoming.current_url).slice(0, 2048) : null,
      null,
      Math.min(Math.max(Number(incoming.max_steps ?? 15), 1), 200),
      incoming.manual_takeover ? 1 : 0,
      incoming.created_at || utcNowIso(),
      incoming.started_at ?? null,
      incoming.completed_at ?? null,
      incoming.elapsed_ms ?? null,
      incoming.task_timeout_ms ?? getEnvTaskTimeoutMs(),
      incoming.approval_wait_ms ?? 0,
      incoming.model_name ? String(incoming.model_name).slice(0, 128) : null,
      JSON.stringify(Array.isArray(incoming.extracted_records) ? incoming.extracted_records : []),
      incoming.report_json ?? null,
      JSON.stringify(Array.isArray(incoming.report_ids) ? incoming.report_ids : []),
      incoming.error_stage ? String(incoming.error_stage).slice(0, 200) : null,
      incoming.error_message ? String(incoming.error_message).slice(0, 2000) : null,
      JSON.stringify(Array.isArray(incoming.logs) ? incoming.logs : []),
      incoming.research_mode ? String(incoming.research_mode).slice(0, 40) : "general",
      JSON.stringify(Array.isArray(incoming.requested_fields) ? incoming.requested_fields : []),
      incoming.research_stats ? JSON.stringify(incoming.research_stats) : null,
      null,
      null,
      incoming.pending_intervention ? JSON.stringify(incoming.pending_intervention) : null,
      incoming.intervention_history ? JSON.stringify(incoming.intervention_history) : null,
      incoming.verification ? JSON.stringify(incoming.verification) : null
    );
    return "inserted";
  }

  // Merge non-destructively: only fill missing report_ids/extracted_records/additional_instructions/short_title or advance to terminal status
  const mergedReportIds = Array.from(
    new Set([
      ...(existing.report_ids || []),
      ...(Array.isArray(incoming.report_ids) ? incoming.report_ids : []),
    ])
  );
  const existingHasRecords = (existing.extracted_records || []).length > 0;
  const incomingHasRecords =
    Array.isArray(incoming.extracted_records) && incoming.extracted_records.length > 0;
  const incomingAdditional = parseAdditionalInstructions(incoming.additional_instructions);
  const existingAdditional = existing.additional_instructions || [];
  const mergedAdditionalMap = new Map<string, AdditionalInstructionItem>();
  for (const it of existingAdditional) mergedAdditionalMap.set(it.id, it);
  for (const it of incomingAdditional) {
    if (!mergedAdditionalMap.has(it.id)) mergedAdditionalMap.set(it.id, it);
  }
  const mergedAdditional = Array.from(mergedAdditionalMap.values()).sort((a, b) =>
    a.created_at.localeCompare(b.created_at)
  );

  let changed = false;
  const patch: Partial<TaskRecord> = {};
  if (mergedReportIds.length > (existing.report_ids || []).length) {
    patch.report_ids = mergedReportIds;
    changed = true;
  }
  if (!existingHasRecords && incomingHasRecords) {
    patch.extracted_records = incoming.extracted_records;
    changed = true;
  }
  if (!existing.report_json && incoming.report_json) {
    patch.report_json = incoming.report_json;
    changed = true;
  }
  if (mergedAdditional.length > existingAdditional.length) {
    patch.additional_instructions = mergedAdditional;
    changed = true;
  }
  if (
    typeof incoming.short_title === "string" &&
    incoming.short_title.trim() &&
    existing.short_title === deriveShortTaskTitle(existing.instruction) &&
    incoming.short_title.trim() !== existing.short_title
  ) {
    patch.short_title = incoming.short_title.trim().slice(0, 120);
    changed = true;
  }
  if (!TERMINAL_TASK_STATUSES.has(existing.status) && TERMINAL_TASK_STATUSES.has(safeStatus)) {
    if (safeStatus === "completed" && incoming.verification) {
      patch.verification = { ...incoming.verification, gate_verified: true, final_decision: "completed" };
    } else if (incoming.verification && !existing.verification) {
      patch.verification = incoming.verification;
    }
    patch.status = safeStatus;
    patch.completed_at = incoming.completed_at || utcNowIso();
    changed = true;
  }
  if (!changed) return "skipped";
  updateTask(existing.id, patch, true);
  return "updated";
}

export function importStepIfMissing(
  ownerId: string,
  taskId: string,
  step: Partial<StepRecord> & { step_index: number }
): boolean {
  if (!SAFE_ID_RE.test(taskId)) return false;
  const task = getTask(taskId);
  if (!task || task.owner_id !== ownerId) return false;
  const stepIndex = Number(step.step_index);
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex > 500) return false;

  const existing = db
    .prepare("SELECT step_index FROM task_steps WHERE task_id = ? AND step_index = ?")
    .get(taskId, stepIndex);
  if (existing) return false;

  db.prepare(`
    INSERT INTO task_steps (
      task_id, step_index, action_type, tool_name, description, reason,
      status, url, screenshot_path, timestamp, duration_ms, error, observation_summary
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    taskId,
    stepIndex,
    step.action_type === "write" || step.action_type === "consequential"
      ? step.action_type
      : "readonly",
    step.tool_name ? String(step.tool_name).slice(0, 128) : null,
    String(step.description || "").slice(0, 2000),
    step.reason ? String(step.reason).slice(0, 2000) : null,
    String(step.status || "done").slice(0, 40),
    step.url ? String(step.url).slice(0, 2048) : null,
    step.screenshot_path ? String(step.screenshot_path).slice(0, 1024) : null,
    step.timestamp || utcNowIso(),
    typeof step.duration_ms === "number" ? step.duration_ms : null,
    step.error ? String(step.error).slice(0, 2000) : null,
    step.observation_summary ? String(step.observation_summary).slice(0, 4000) : null
  );
  return true;
}

export function importReportIfMissingOrNewer(
  ownerId: string,
  incoming: Partial<ReportFileRecord> & {
    id: string;
    task_id: string;
    format: ReportFileRecord["format"];
    filename: string;
  }
): "inserted" | "updated" | "skipped" {
  if (!SAFE_ID_RE.test(incoming.id) || !SAFE_ID_RE.test(incoming.task_id)) return "skipped";
  const task = getTask(incoming.task_id);
  if (!task || task.owner_id !== ownerId) return "skipped";

  const existing = getReportRecord(incoming.id);
  if (existing && existing.owner_id !== ownerId) return "skipped";

  const safeFormat =
    incoming.format === "xlsx" ||
    incoming.format === "csv" ||
    incoming.format === "json" ||
    incoming.format === "pdf" ||
    incoming.format === "docx"
      ? incoming.format
      : "json";
  const safeFilename = path.basename(String(incoming.filename)).slice(0, 256);

  if (!existing) {
    saveReportRecord({
      id: incoming.id,
      task_id: incoming.task_id,
      owner_id: ownerId,
      format: safeFormat,
      filename: safeFilename,
      source_url: incoming.source_url ? String(incoming.source_url).slice(0, 2048) : null,
      record_count: Number(incoming.record_count ?? 0),
      size_bytes: Number(incoming.size_bytes ?? 0),
      created_at: incoming.created_at || utcNowIso(),
      download_count: Number(incoming.download_count ?? 0),
      last_downloaded_at: incoming.last_downloaded_at ?? null,
      report_data_json: incoming.report_data_json ?? null,
    });
    return "inserted";
  }

  // Only enrich missing report_data_json or higher download_count
  const nextDownloadCount = Math.max(
    existing.download_count,
    Number(incoming.download_count ?? 0)
  );
  const needsData = !existing.report_data_json && Boolean(incoming.report_data_json);
  if (!needsData && nextDownloadCount === existing.download_count) return "skipped";

  saveReportRecord({
    ...existing,
    download_count: nextDownloadCount,
    last_downloaded_at: incoming.last_downloaded_at || existing.last_downloaded_at,
    report_data_json: existing.report_data_json || incoming.report_data_json || null,
  });
  return "updated";
}

export function importApprovalIfMissingOrNewer(
  ownerId: string,
  incoming: Partial<ApprovalRecord> & { id: string; task_id: string }
): "inserted" | "updated" | "skipped" {
  if (!SAFE_ID_RE.test(incoming.id) || !SAFE_ID_RE.test(incoming.task_id)) return "skipped";
  const task = getTask(incoming.task_id);
  if (!task || task.owner_id !== ownerId) return "skipped";

  const existing = getApproval(incoming.id);
  if (existing && existing.owner_id !== ownerId) return "skipped";

  const safeStatus =
    incoming.status === "approved" || incoming.status === "rejected"
      ? incoming.status
      : "pending";
  const safeAction =
    incoming.action_type === "write" || incoming.action_type === "consequential"
      ? incoming.action_type
      : "consequential";

  if (!existing) {
    createApproval({
      id: incoming.id,
      task_id: incoming.task_id,
      owner_id: ownerId,
      step_index: Number(incoming.step_index ?? 0),
      tool_name: String(incoming.tool_name || "action").slice(0, 128),
      action_type: safeAction,
      target_url: String(incoming.target_url || "").slice(0, 2048),
      description: String(incoming.description || "").slice(0, 2000),
      details: {},
      rationale: String(incoming.rationale || "").slice(0, 2000),
      status: safeStatus,
      reason: incoming.reason ? String(incoming.reason).slice(0, 1000) : null,
      screenshot_path: incoming.screenshot_path
        ? String(incoming.screenshot_path).slice(0, 1024)
        : null,
      created_at: incoming.created_at || utcNowIso(),
      decided_at: incoming.decided_at ?? null,
      wait_ms: typeof incoming.wait_ms === "number" ? incoming.wait_ms : null,
    });
    return "inserted";
  }

  if (existing.status === "pending" && safeStatus !== "pending") {
    updateApproval(existing.id, {
      status: safeStatus,
      reason: incoming.reason ? String(incoming.reason).slice(0, 1000) : existing.reason,
      decided_at: incoming.decided_at || utcNowIso(),
      wait_ms: typeof incoming.wait_ms === "number" ? incoming.wait_ms : existing.wait_ms,
    });
    return "updated";
  }
  return "skipped";
}

export function importIntegrationIfMissing(
  ownerId: string,
  incoming: Partial<IntegrationConfig> & { id: string; name: string; base_url: string }
): boolean {
  if (!SAFE_ID_RE.test(incoming.id)) return false;
  const existing = getIntegration(incoming.id);
  if (existing) return false;
  if (!/^https?:\/\//i.test(String(incoming.base_url))) return false;

  const validAuth = new Set(["none", "form_login", "header_token", "manual_session"]);
  const validStatus = new Set(["configured", "unverified", "reachable", "unreachable"]);
  saveIntegration({
    id: incoming.id,
    owner_id: ownerId,
    name: String(incoming.name).slice(0, 100),
    base_url: String(incoming.base_url).slice(0, 2048),
    description: String(incoming.description || "").slice(0, 500),
    auth_type: (validAuth.has(String(incoming.auth_type))
      ? incoming.auth_type
      : "none") as IntegrationConfig["auth_type"],
    auth_notes: String(incoming.auth_notes || "").slice(0, 500),
    status: (validStatus.has(String(incoming.status))
      ? incoming.status
      : "configured") as IntegrationConfig["status"],
    last_checked_at: incoming.last_checked_at ?? null,
    created_at: incoming.created_at || utcNowIso(),
  });
  return true;
}

// ---- Downloads (Local Download Bridge) ----
function rowToDownload(row: Record<string, unknown>): DownloadRecord {
  return {
    id: String(row.id),
    owner_id: String(row.owner_id),
    task_id: row.task_id ? String(row.task_id) : null,
    report_id: row.report_id ? String(row.report_id) : null,
    source_url: row.source_url ? String(row.source_url) : null,
    filename: String(row.filename),
    safe_filename: String(row.safe_filename),
    mime_type: String(row.mime_type || "application/octet-stream"),
    file_category: (row.file_category || "other") as DownloadFileCategory,
    size_bytes: Number(row.size_bytes ?? 0),
    bytes_downloaded: Number(row.bytes_downloaded ?? 0),
    progress: Number(row.progress ?? 0),
    status: String(row.status || "pending_approval") as DownloadStatus,
    approval_id: row.approval_id ? String(row.approval_id) : null,
    duplicate_policy: (row.duplicate_policy || "rename") as DuplicatePolicy,
    destination_folder: String(row.destination_folder || "Downloads"),
    local_path: row.local_path ? String(row.local_path) : null,
    stored_path: row.stored_path ? String(row.stored_path) : null,
    sha256: row.sha256 ? String(row.sha256) : null,
    error_message: row.error_message ? String(row.error_message) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    completed_at: row.completed_at ? String(row.completed_at) : null,
  };
}

export function createDownloadRecord(record: DownloadRecord): DownloadRecord {
  db.prepare(
    `INSERT INTO downloads (
      id, owner_id, task_id, report_id, source_url, filename, safe_filename,
      mime_type, file_category, size_bytes, bytes_downloaded, progress, status,
      approval_id, duplicate_policy, destination_folder, local_path, stored_path,
      sha256, error_message, created_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    record.id,
    record.owner_id,
    record.task_id ?? null,
    record.report_id ?? null,
    record.source_url ?? null,
    record.filename,
    record.safe_filename,
    record.mime_type,
    record.file_category,
    record.size_bytes,
    record.bytes_downloaded,
    record.progress,
    record.status,
    record.approval_id ?? null,
    record.duplicate_policy,
    record.destination_folder,
    record.local_path ?? null,
    record.stored_path ?? null,
    record.sha256 ?? null,
    record.error_message ?? null,
    record.created_at,
    record.updated_at,
    record.completed_at ?? null
  );
  return record;
}

export function getDownloadRecord(id: string): DownloadRecord | null {
  const row = db
    .prepare("SELECT * FROM downloads WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
  return row ? rowToDownload(row) : null;
}

export function listDownloadsForOwner(
  ownerId: string,
  options?: { status?: string; taskId?: string; category?: string }
): DownloadRecord[] {
  const clauses = ["owner_id = ?"];
  const params: Array<string> = [ownerId];
  if (options?.status && options.status !== "all") {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options?.taskId) {
    clauses.push("task_id = ?");
    params.push(options.taskId);
  }
  if (options?.category && options.category !== "all") {
    clauses.push("file_category = ?");
    params.push(options.category);
  }
  const rows = db
    .prepare(`SELECT * FROM downloads WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT 250`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(rowToDownload);
}

export function updateDownloadRecord(
  id: string,
  patch: Partial<
    Pick<
      DownloadRecord,
      | "filename"
      | "safe_filename"
      | "mime_type"
      | "file_category"
      | "size_bytes"
      | "bytes_downloaded"
      | "progress"
      | "status"
      | "approval_id"
      | "duplicate_policy"
      | "destination_folder"
      | "local_path"
      | "stored_path"
      | "sha256"
      | "error_message"
      | "completed_at"
    >
  >
): DownloadRecord | null {
  const existing = getDownloadRecord(id);
  if (!existing) return null;
  const next: DownloadRecord = {
    ...existing,
    ...patch,
    updated_at: utcNowIso(),
  };
  db.prepare(
    `UPDATE downloads SET
      filename = ?, safe_filename = ?, mime_type = ?, file_category = ?,
      size_bytes = ?, bytes_downloaded = ?, progress = ?, status = ?,
      approval_id = ?, duplicate_policy = ?, destination_folder = ?,
      local_path = ?, stored_path = ?, sha256 = ?, error_message = ?,
      updated_at = ?, completed_at = ?
     WHERE id = ?`
  ).run(
    next.filename,
    next.safe_filename,
    next.mime_type,
    next.file_category,
    next.size_bytes,
    next.bytes_downloaded,
    next.progress,
    next.status,
    next.approval_id ?? null,
    next.duplicate_policy,
    next.destination_folder,
    next.local_path ?? null,
    next.stored_path ?? null,
    next.sha256 ?? null,
    next.error_message ?? null,
    next.updated_at,
    next.completed_at ?? null,
    id
  );
  return next;
}

export function deleteDownloadRecordForOwner(id: string, ownerId: string): DownloadRecord | null {
  const existing = getDownloadRecord(id);
  if (!existing || existing.owner_id !== ownerId) return null;
  db.prepare("DELETE FROM downloads WHERE id = ? AND owner_id = ?").run(id, ownerId);
  return existing;
}

export interface VoiceVocabularyRow {
  id: string;
  owner_id: string;
  term: string;
  category: string;
  hints: string | null;
  created_at: string;
}

export function listVoiceVocabulary(ownerId: string): VoiceVocabularyRow[] {
  return db
    .prepare(
      "SELECT id, owner_id, term, category, hints, created_at FROM voice_vocabulary WHERE owner_id = ? ORDER BY created_at DESC LIMIT 200"
    )
    .all(ownerId) as unknown as VoiceVocabularyRow[];
}

export function addVoiceVocabulary(
  ownerId: string,
  term: string,
  category = "custom",
  hints: string | null = null
): VoiceVocabularyRow {
  const cleanTerm = String(term || "").trim().slice(0, 80);
  const cleanCat = String(category || "custom").trim().slice(0, 32);
  const cleanHints = hints ? String(hints).trim().slice(0, 200) : null;
  const id = crypto.randomUUID();
  const created_at = utcNowIso();
  db.prepare(
    "INSERT INTO voice_vocabulary (id, owner_id, term, category, hints, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(id, ownerId, cleanTerm, cleanCat, cleanHints, created_at);
  return { id, owner_id: ownerId, term: cleanTerm, category: cleanCat, hints: cleanHints, created_at };
}

export function deleteVoiceVocabularyForOwner(id: string, ownerId: string): boolean {
  const res = db
    .prepare("DELETE FROM voice_vocabulary WHERE id = ? AND owner_id = ?")
    .run(id, ownerId) as { changes?: number };
  return (res?.changes ?? 0) > 0;
}

export interface VoiceRecordingRow {
  id: string;
  owner_id: string;
  task_id: string | null;
  stored_name: string;
  mime_type: string;
  size_bytes: number;
  duration_ms: number | null;
  pass1_transcript: string | null;
  corrected_transcript: string | null;
  detected_language: string | null;
  created_at: string;
}

export function saveVoiceRecordingRecord(rec: Omit<VoiceRecordingRow, "created_at">): VoiceRecordingRow {
  const created_at = utcNowIso();
  db.prepare(
    `INSERT INTO voice_recordings
      (id, owner_id, task_id, stored_name, mime_type, size_bytes, duration_ms, pass1_transcript, corrected_transcript, detected_language, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    rec.id,
    rec.owner_id,
    rec.task_id ?? null,
    rec.stored_name,
    rec.mime_type,
    rec.size_bytes,
    rec.duration_ms ?? null,
    rec.pass1_transcript ?? null,
    rec.corrected_transcript ?? null,
    rec.detected_language ?? null,
    created_at
  );
  return { ...rec, created_at };
}

export function deleteVoiceRecordingForOwner(id: string, ownerId: string): VoiceRecordingRow | null {
  const existing = db
    .prepare("SELECT * FROM voice_recordings WHERE id = ? AND owner_id = ?")
    .get(id, ownerId) as unknown as VoiceRecordingRow | undefined;
  if (!existing) return null;
  db.prepare("DELETE FROM voice_recordings WHERE id = ? AND owner_id = ?").run(id, ownerId);
  return existing;
}

// Storage metadata
export function getStorageMeta() {
  return {
    backend: "firestore_cloud_sync_plus_sqlite",
    file: "data/z-operator.db",
    engine: "Cloud Firestore (durable cloud persistence) + SQLite 3 (local WAL cache)",
    durableAcrossProcessRestart: true,
    durableAcrossContainerWipe: true,
    cloudProvider: "Firebase Cloud Firestore",
    note: "Google-authenticated accounts automatically sync tasks, execution steps, reports, settings, approvals, and integrations to Cloud Firestore for persistence across container wipes, restarts, and relogins. Email/password accounts use local SQLite storage until linked via Google sign-in.",
  };
}



