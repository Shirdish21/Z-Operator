import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import { db } from "./firebase.js";
import { apiFetch } from "./api.js";
import { OperationType, handleFirestoreError } from "./firestoreErrors.js";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const VALID_TASK_STATUSES = new Set([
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

const VALID_STEP_STATUSES = new Set([
  "pending",
  "running",
  "paused",
  "approved",
  "rejected",
  "done",
  "error",
  "recovered",
  "cancelled",
]);

const VALID_ACTION_TYPES = new Set(["readonly", "write", "consequential"]);
const VALID_FORMATS = new Set(["csv", "xlsx", "json", "pdf", "docx"]);
const VALID_APPROVAL_STATUSES = new Set(["pending", "approved", "rejected"]);
const VALID_AUTH_TYPES = new Set(["none", "form_login", "header_token", "manual_session"]);
const VALID_INTEGRATION_STATUSES = new Set(["configured", "unverified", "reachable", "unreachable"]);

function str(val, maxLen = 2000) {
  if (val === null || val === undefined) return "";
  return String(val).slice(0, maxLen);
}

function num(val, min = 0, max = 86400000, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function safeIso(val) {
  if (!val) return "";
  const s = String(val).slice(0, 64);
  return s;
}

function isSafeDocId(id) {
  return typeof id === "string" && SAFE_ID_RE.test(id);
}

// Convert arbitrary record values to clean Firestore-native types (no undefined, no base64 data URIs, bounded size)
function sanitizeValue(val, depth = 0) {
  if (depth > 3) return null;
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    if (val.startsWith("data:image/")) return "";
    return val.slice(0, 1200);
  }
  if (Array.isArray(val)) {
    return val.slice(0, 30).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof val === "object") {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(val)) {
      if (count >= 30) break;
      if (v === undefined || typeof v === "function") continue;
      const safeKey = String(k).slice(0, 64);
      if (!safeKey) continue;
      out[safeKey] = sanitizeValue(v, depth + 1);
      count++;
    }
    return out;
  }
  return String(val).slice(0, 300);
}

function sanitizeRecordList(records, maxItems = 150) {
  if (!Array.isArray(records)) return [];
  const list = [];
  for (const raw of records.slice(0, maxItems)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    list.push(sanitizeValue(raw, 0));
  }
  return list;
}

function sanitizeMap(obj, maxKeys = 20) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (count >= maxKeys) break;
    if (v === undefined || typeof v === "function") continue;
    out[String(k).slice(0, 64)] = sanitizeValue(v, 1);
    count++;
  }
  return out;
}

// Keep Firestore documents strictly below 1 MiB
function trimRecordsToBudget(records, maxApproxBytes = 420_000) {
  const clean = sanitizeRecordList(records, 250);
  let total = 0;
  const out = [];
  for (const rec of clean) {
    let est = 128;
    try {
      est = JSON.stringify(rec).length;
    } catch {
      continue;
    }
    if (total + est > maxApproxBytes) break;
    total += est;
    out.push(rec);
  }
  return out;
}

export function buildUserProfilePayload(firebaseUser, legacyOwnerId = "") {
  const payload = {
    uid: firebaseUser.uid,
    email: firebaseUser.email, // must match request.auth.token.email verbatim
    displayName: str(firebaseUser.displayName || firebaseUser.email?.split("@")[0] || "Operator", 100) || "Operator",
    emailVerified: Boolean(firebaseUser.emailVerified),
    updatedAt: serverTimestamp(),
  };
  if (legacyOwnerId && isSafeDocId(legacyOwnerId)) {
    payload.legacyOwnerId = legacyOwnerId;
  }
  return payload;
}

export function buildSettingsPayload(uid, s) {
  return {
    ownerId: uid,
    modelName: str(s?.model_name || "gemini-2.5-flash", 100) || "gemini-2.5-flash",
    maxSteps: Math.round(num(s?.max_steps, 1, 100, 35)),
    stepTimeoutMs: Math.round(num(s?.step_timeout_ms, 1000, 300000, 20000)),
    taskTimeoutMs: Math.round(num(s?.task_timeout_ms, 10000, 3600000, 600000)),
    maxConcurrentSessions: Math.round(num(s?.max_concurrent_sessions, 1, 10, 2)),
    captureScreenshots: Boolean(s?.capture_screenshots ?? true),
    blockPrivateNetworks: Boolean(s?.block_private_networks ?? true),
    requireApprovalForWrites: Boolean(s?.require_approval_for_writes ?? true),
    retentionDays: Math.round(num(s?.retention_days, 1, 3650, 30)),
    updatedAt: serverTimestamp(),
  };
}

export function buildTaskPayload(uid, t, isCreate) {
  const status = VALID_TASK_STATUSES.has(t.status) ? t.status : "completed";
  const plan = Array.isArray(t.plan)
    ? t.plan.slice(0, 50).map((item) => sanitizeValue(item, 1))
    : [];
  const extractedRecords = trimRecordsToBudget(t.extracted_records || [], 350_000);
  const reportIds = Array.isArray(t.report_ids)
    ? t.report_ids.slice(0, 100).map((v) => str(v, 128)).filter(Boolean)
    : [];
  const logs = Array.isArray(t.logs)
    ? t.logs.slice(-200).map((v) => str(v, 500))
    : [];
  const requestedFields = Array.isArray(t.requested_fields)
    ? t.requested_fields.slice(0, 50).map((v) => str(v, 100))
    : [];
  const additionalInstructions = Array.isArray(t.additional_instructions)
    ? t.additional_instructions
        .slice(-100)
        .filter((item) => item && typeof item === "object" && typeof item.text === "string" && item.text.trim())
        .map((item) => ({
          id: str(item.id || `${Date.now()}`, 128),
          text: str(item.text, 2000),
          created_at: safeIso(item.created_at) || new Date().toISOString(),
        }))
    : [];

  const payload = {
    id: t.id,
    ownerId: uid,
    shortTitle: str(t.short_title, 120),
    instruction: str(t.instruction || "Autonomous browser task", 4000) || "Autonomous browser task",
    additionalInstructions,
    targetUrl: str(t.target_url, 2048),
    objective: str(t.objective, 2000),
    status,
    plan,
    currentStepIndex: Math.round(num(t.current_step_index, 0, 500, 0)),
    currentUrl: str(t.current_url, 2048),
    maxSteps: Math.round(num(t.max_steps, 1, 200, 15)),
    manualTakeover: Boolean(t.manual_takeover),
    createdAtIso: safeIso(t.created_at) || new Date().toISOString(),
    startedAtIso: safeIso(t.started_at),
    completedAtIso: safeIso(t.completed_at),
    elapsedMs: Math.round(num(t.elapsed_ms, 0, 86400000, 0)),
    taskTimeoutMs: Math.round(num(t.task_timeout_ms, 0, 86400000, 600000)),
    approvalWaitMs: Math.round(num(t.approval_wait_ms, 0, 86400000, 0)),
    modelName: str(t.model_name, 128),
    extractedRecords,
    reportIds,
    errorStage: str(t.error_stage, 200),
    errorMessage: str(t.error_message, 2000),
    logs,
    researchMode: str(t.research_mode || "general", 40) || "general",
    requestedFields,
    updatedAt: serverTimestamp(),
  };

  if (isCreate) {
    payload.createdAt = serverTimestamp();
  }

  const researchStats = sanitizeMap(t.research_stats, 30);
  if (researchStats) payload.researchStats = researchStats;

  const verification = sanitizeMap(t.verification, 25);
  if (verification) payload.verification = verification;

  const pendingIntervention = sanitizeMap(t.pending_intervention, 25);
  if (pendingIntervention) {
    payload.pendingIntervention = pendingIntervention;
  } else if (!isCreate) {
    payload.pendingIntervention = null;
  }

  if (Array.isArray(t.intervention_history) && t.intervention_history.length > 0) {
    payload.interventionHistory = t.intervention_history
      .slice(-50)
      .filter((item) => item && typeof item === "object" && !Array.isArray(item))
      .map((item) => sanitizeValue(item, 0));
  } else if (!isCreate) {
    payload.interventionHistory = [];
  }

  if (t.report_json && typeof t.report_json === "string") {
    try {
      const parsed = JSON.parse(t.report_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const summary = sanitizeMap(
          {
            summary: parsed.summary || parsed.title || "",
            status: parsed.status || status,
            recordCount: extractedRecords.length,
          },
          50
        );
        if (summary) payload.reportSummary = summary;
      }
    } catch {
      // Ignore non-JSON summary
    }
  }

  return payload;
}

export function buildStepPayload(uid, taskId, s) {
  return {
    taskId,
    ownerId: uid,
    stepIndex: Math.round(num(s.step_index, 0, 500, 0)),
    actionType: VALID_ACTION_TYPES.has(s.action_type) ? s.action_type : "readonly",
    toolName: str(s.tool_name, 128),
    description: str(s.description, 2000),
    reason: str(s.reason, 2000),
    status: VALID_STEP_STATUSES.has(s.status) ? s.status : "done",
    url: str(s.url, 2048),
    screenshotPath: str(s.screenshot_path, 1024),
    timestampIso: safeIso(s.timestamp),
    durationMs: Math.round(num(s.duration_ms, 0, 3600000, 0)),
    error: str(s.error, 2000),
    observationSummary: str(s.observation_summary, 4000),
    updatedAt: serverTimestamp(),
  };
}

export function buildReportPayload(uid, r, isCreate) {
  let rawRecords = Array.isArray(r.records) ? r.records : [];
  if (rawRecords.length === 0 && typeof r.report_data_json === "string") {
    try {
      const parsed = JSON.parse(r.report_data_json);
      if (Array.isArray(parsed)) rawRecords = parsed;
      else if (parsed && Array.isArray(parsed.records)) rawRecords = parsed.records;
    } catch {
      rawRecords = [];
    }
  }
  const records = trimRecordsToBudget(rawRecords, 450_000);

  const payload = {
    id: r.id,
    taskId: r.task_id,
    ownerId: uid,
    format: VALID_FORMATS.has(r.format) ? r.format : "json",
    filename: str(r.filename || `report-${r.id}.json`, 256) || `report-${r.id}.json`,
    sourceUrl: str(r.source_url, 2048),
    recordCount: Math.round(num(r.record_count ?? records.length, 0, 50000, 0)),
    sizeBytes: Math.round(num(r.size_bytes, 0, 100000000, 0)),
    createdAtIso: safeIso(r.created_at) || new Date().toISOString(),
    downloadCount: Math.round(num(r.download_count, 0, 1000000, 0)),
    lastDownloadedAtIso: safeIso(r.last_downloaded_at),
    records,
    updatedAt: serverTimestamp(),
  };
  if (isCreate) payload.createdAt = serverTimestamp();
  return payload;
}

export function buildApprovalPayload(uid, a, isCreate) {
  const payload = {
    id: a.id,
    taskId: a.task_id,
    ownerId: uid,
    stepIndex: Math.round(num(a.step_index, 0, 500, 0)),
    toolName: str(a.tool_name, 128),
    actionType: VALID_ACTION_TYPES.has(a.action_type) ? a.action_type : "consequential",
    targetUrl: str(a.target_url, 2048),
    description: str(a.description, 2000),
    rationale: str(a.rationale, 2000),
    status: VALID_APPROVAL_STATUSES.has(a.status) ? a.status : "pending",
    reason: str(a.reason, 1000),
    screenshotPath: str(a.screenshot_path, 1024),
    createdAtIso: safeIso(a.created_at) || new Date().toISOString(),
    decidedAtIso: safeIso(a.decided_at),
    waitMs: Math.round(num(a.wait_ms, 0, 86400000, 0)),
    updatedAt: serverTimestamp(),
  };
  if (isCreate) payload.createdAt = serverTimestamp();
  return payload;
}

export function buildIntegrationPayload(uid, ig, isCreate) {
  const baseUrl = str(ig.base_url, 2048);
  const safeBaseUrl = /^https?:\/\//i.test(baseUrl) ? baseUrl : `https://${baseUrl}`;
  const payload = {
    id: ig.id,
    ownerId: uid,
    name: str(ig.name || "Target Site", 100) || "Target Site",
    baseUrl: safeBaseUrl,
    description: str(ig.description, 500),
    authType: VALID_AUTH_TYPES.has(ig.auth_type) ? ig.auth_type : "none",
    authNotes: str(ig.auth_notes, 500),
    status: VALID_INTEGRATION_STATUSES.has(ig.status) ? ig.status : "configured",
    lastCheckedAtIso: safeIso(ig.last_checked_at),
    createdAtIso: safeIso(ig.created_at) || new Date().toISOString(),
    updatedAt: serverTimestamp(),
  };
  if (isCreate) payload.createdAt = serverTimestamp();
  return payload;
}

async function ensureUserProfile(firebaseUser, legacyOwnerId) {
  const path = `users/${firebaseUser.uid}`;
  const ref = doc(db, "users", firebaseUser.uid);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ...buildUserProfilePayload(firebaseUser, legacyOwnerId),
        createdAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        displayName:
          str(firebaseUser.displayName || snap.data()?.displayName || "Operator", 100) ||
          "Operator",
        ...(legacyOwnerId && isSafeDocId(legacyOwnerId) ? { legacyOwnerId } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
    throw err;
  }
}

export async function syncSettingsToCloud(uid, settings) {
  if (!uid || !settings) return;
  const path = `users/${uid}/settings/default`;
  const ref = doc(db, "users", uid, "settings", "default");
  try {
    await setDoc(ref, buildSettingsPayload(uid, settings));
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function syncTaskToCloud(uid, task) {
  if (!uid || !task || !isSafeDocId(task.id)) return;
  const taskPath = `users/${uid}/tasks/${task.id}`;
  const taskRef = doc(db, "users", uid, "tasks", task.id);
  try {
    const existing = await getDoc(taskRef);
    if (!existing.exists()) {
      await setDoc(taskRef, buildTaskPayload(uid, task, true));
    } else {
      const existingData = existing.data();
      const existingTerminal =
        existingData?.status === "completed" ||
        existingData?.status === "partial" ||
        existingData?.status === "blocked" ||
        existingData?.status === "failed" ||
        existingData?.status === "cancelled";
      const payload = buildTaskPayload(uid, task, false);
      if (existingTerminal) {
        // Respect Firestore terminal-state immutability rule
        payload.status = existingData.status;
      }
      await updateDoc(taskRef, payload);
    }

    // Sync steps if attached
    if (Array.isArray(task.steps)) {
      for (const s of task.steps.slice(0, 200)) {
        const stepId = `step-${s.step_index}`;
        const stepRef = doc(db, "users", uid, "tasks", task.id, "steps", stepId);
        try {
          await setDoc(stepRef, buildStepPayload(uid, task.id, s));
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, `${taskPath}/steps/${stepId}`);
        }
      }
    }

    // Sync reports if attached
    if (Array.isArray(task.reports)) {
      await syncReportsToCloud(uid, task.reports);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, taskPath);
  }
}

export async function syncReportsToCloud(uid, reports) {
  if (!uid || !Array.isArray(reports)) return;
  for (const r of reports.slice(0, 200)) {
    if (!r || !isSafeDocId(r.id) || !isSafeDocId(r.task_id)) continue;
    const path = `users/${uid}/reports/${r.id}`;
    const ref = doc(db, "users", uid, "reports", r.id);
    try {
      const existing = await getDoc(ref);
      if (!existing.exists()) {
        await setDoc(ref, buildReportPayload(uid, r, true));
      } else {
        await updateDoc(ref, buildReportPayload(uid, r, false));
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
    }
  }
}

export async function syncApprovalToCloud(uid, approval) {
  if (!uid || !approval || !isSafeDocId(approval.id) || !isSafeDocId(approval.task_id)) return;
  const path = `users/${uid}/approvals/${approval.id}`;
  const ref = doc(db, "users", uid, "approvals", approval.id);
  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, buildApprovalPayload(uid, approval, true));
    } else {
      await updateDoc(ref, buildApprovalPayload(uid, approval, false));
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function syncIntegrationToCloud(uid, integration) {
  if (!uid || !integration || !isSafeDocId(integration.id)) return;
  if (!/^https?:\/\//i.test(String(integration.base_url || ""))) return;
  const path = `users/${uid}/integrations/${integration.id}`;
  const ref = doc(db, "users", uid, "integrations", integration.id);
  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, buildIntegrationPayload(uid, integration, true));
    } else {
      await updateDoc(ref, buildIntegrationPayload(uid, integration, false));
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteTaskFromCloud(uid, taskId) {
  if (!uid || !isSafeDocId(taskId)) return;
  const path = `users/${uid}/tasks/${taskId}`;
  try {
    // Clean up bounded step subdocs first
    const stepsSnap = await getDocs(
      query(
        collection(db, "users", uid, "tasks", taskId, "steps"),
        where("ownerId", "==", uid),
        where("taskId", "==", taskId),
        limit(200)
      )
    );
    for (const d of stepsSnap.docs) {
      await deleteDoc(d.ref);
    }

    // Clean up chunked screenshot metadata + ordered binary chunks
    const shotsSnap = await getDocs(
      query(
        collection(db, "users", uid, "tasks", taskId, "screenshots"),
        where("ownerId", "==", uid),
        where("taskId", "==", taskId),
        limit(200)
      )
    );
    for (const shotDoc of shotsSnap.docs) {
      const shotId = shotDoc.id;
      const chunksSnap = await getDocs(
        query(
          collection(db, "users", uid, "tasks", taskId, "screenshots", shotId, "chunks"),
          where("ownerId", "==", uid),
          where("taskId", "==", taskId),
          where("screenshotId", "==", shotId),
          limit(64)
        )
      );
      for (const chunkDoc of chunksSnap.docs) {
        await deleteDoc(chunkDoc.ref);
      }
      await deleteDoc(shotDoc.ref);
    }

    await deleteDoc(doc(db, "users", uid, "tasks", taskId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function migrateScreenshotsToCloud(force = false) {
  return apiFetch("/api/screenshots/migrate", {
    method: "POST",
    body: { force: Boolean(force) },
  });
}

export async function deleteIntegrationFromCloud(uid, integrationId) {
  if (!uid || !isSafeDocId(integrationId)) return;
  const path = `users/${uid}/integrations/${integrationId}`;
  try {
    await deleteDoc(doc(db, "users", uid, "integrations", integrationId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// Bidirectional non-destructive sync on login/session restore
export async function hydrateAndSyncUserData(firebaseUser, backendUserId = "") {
  if (!firebaseUser || !firebaseUser.emailVerified) {
    return { status: "unverified", imported: 0, pushed: 0 };
  }
  const uid = firebaseUser.uid;
  await ensureUserProfile(firebaseUser, backendUserId);

  // 1. Read Cloud Firestore (bounded & explicitly owner-scoped for rule compliance)
  const cloud = {
    settings: null,
    tasks: [],
    stepsByTask: {},
    reports: [],
    approvals: [],
    integrations: [],
  };

  try {
    const settingsSnap = await getDoc(doc(db, "users", uid, "settings", "default"));
    if (settingsSnap.exists()) {
      const s = settingsSnap.data();
      cloud.settings = {
        model_name: s.modelName,
        max_steps: s.maxSteps,
        step_timeout_ms: s.stepTimeoutMs,
        task_timeout_ms: s.taskTimeoutMs,
        max_concurrent_sessions: s.maxConcurrentSessions,
        capture_screenshots: s.captureScreenshots,
        block_private_networks: s.blockPrivateNetworks,
        require_approval_for_writes: s.requireApprovalForWrites,
        retention_days: s.retentionDays,
        updated_at:
          s.updatedAt && typeof s.updatedAt.toDate === "function"
            ? s.updatedAt.toDate().toISOString()
            : new Date(0).toISOString(),
      };
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}/settings/default`);
  }

  try {
    const tasksSnap = await getDocs(
      query(collection(db, "users", uid, "tasks"), where("ownerId", "==", uid), limit(100))
    );
    for (const d of tasksSnap.docs) {
      const t = d.data();
      cloud.tasks.push({
        id: t.id,
        short_title: t.shortTitle || null,
        instruction: t.instruction,
        additional_instructions: Array.isArray(t.additionalInstructions)
          ? t.additionalInstructions
          : [],
        target_url: t.targetUrl || null,
        objective: t.objective || null,
        status: t.status,
        plan: Array.isArray(t.plan) ? t.plan : [],
        current_step_index: t.currentStepIndex ?? 0,
        current_url: t.currentUrl || null,
        max_steps: t.maxSteps ?? 15,
        manual_takeover: Boolean(t.manualTakeover),
        created_at: t.createdAtIso || new Date().toISOString(),
        started_at: t.startedAtIso || null,
        completed_at: t.completedAtIso || null,
        elapsed_ms: t.elapsedMs ?? null,
        task_timeout_ms: t.taskTimeoutMs ?? 600000,
        approval_wait_ms: t.approvalWaitMs ?? 0,
        model_name: t.modelName || null,
        extracted_records: Array.isArray(t.extractedRecords) ? t.extractedRecords : [],
        report_json: t.reportSummary ? JSON.stringify(t.reportSummary) : null,
        report_ids: Array.isArray(t.reportIds) ? t.reportIds : [],
        error_stage: t.errorStage || null,
        error_message: t.errorMessage || null,
        logs: Array.isArray(t.logs) ? t.logs : [],
        research_mode: t.researchMode || "general",
        requested_fields: Array.isArray(t.requestedFields) ? t.requestedFields : [],
        research_stats: t.researchStats || undefined,
        verification: t.verification || null,
        pending_intervention: t.pendingIntervention || null,
        intervention_history: Array.isArray(t.interventionHistory) ? t.interventionHistory : [],
      });

      try {
        const stepsSnap = await getDocs(
          query(
            collection(db, "users", uid, "tasks", t.id, "steps"),
            where("ownerId", "==", uid),
            where("taskId", "==", t.id),
            limit(200)
          )
        );
        cloud.stepsByTask[t.id] = stepsSnap.docs
          .map((sd) => {
            const s = sd.data();
            return {
              step_index: s.stepIndex,
              action_type: s.actionType,
              tool_name: s.toolName || undefined,
              description: s.description || "",
              reason: s.reason || null,
              status: s.status || "done",
              url: s.url || null,
              screenshot_path: s.screenshotPath || null,
              timestamp: s.timestampIso || new Date().toISOString(),
              duration_ms: s.durationMs ?? null,
              error: s.error || null,
              observation_summary: s.observationSummary || null,
            };
          })
          .sort((a, b) => a.step_index - b.step_index);
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, `users/${uid}/tasks/${t.id}/steps`);
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/tasks`);
  }

  try {
    const reportsSnap = await getDocs(
      query(collection(db, "users", uid, "reports"), where("ownerId", "==", uid), limit(200))
    );
    cloud.reports = reportsSnap.docs.map((d) => {
      const r = d.data();
      return {
        id: r.id,
        task_id: r.taskId,
        format: r.format,
        filename: r.filename,
        source_url: r.sourceUrl || null,
        record_count: r.recordCount ?? 0,
        size_bytes: r.sizeBytes ?? 0,
        created_at: r.createdAtIso || new Date().toISOString(),
        download_count: r.downloadCount ?? 0,
        last_downloaded_at: r.lastDownloadedAtIso || null,
        records: Array.isArray(r.records) ? r.records : [],
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/reports`);
  }

  try {
    const approvalsSnap = await getDocs(
      query(collection(db, "users", uid, "approvals"), where("ownerId", "==", uid), limit(100))
    );
    cloud.approvals = approvalsSnap.docs.map((d) => {
      const a = d.data();
      return {
        id: a.id,
        task_id: a.taskId,
        step_index: a.stepIndex ?? 0,
        tool_name: a.toolName || "action",
        action_type: a.actionType || "consequential",
        target_url: a.targetUrl || "",
        description: a.description || "",
        rationale: a.rationale || "",
        status: a.status || "pending",
        reason: a.reason || null,
        screenshot_path: a.screenshotPath || null,
        created_at: a.createdAtIso || new Date().toISOString(),
        decided_at: a.decidedAtIso || null,
        wait_ms: a.waitMs ?? null,
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/approvals`);
  }

  try {
    const intSnap = await getDocs(
      query(collection(db, "users", uid, "integrations"), where("ownerId", "==", uid), limit(50))
    );
    cloud.integrations = intSnap.docs.map((d) => {
      const ig = d.data();
      return {
        id: ig.id,
        name: ig.name,
        base_url: ig.baseUrl,
        description: ig.description || "",
        auth_type: ig.authType || "none",
        auth_notes: ig.authNotes || "",
        status: ig.status || "configured",
        last_checked_at: ig.lastCheckedAtIso || null,
        created_at: ig.createdAtIso || new Date().toISOString(),
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/integrations`);
  }

  // 2. Non-destructively import Cloud -> Backend SQLite (restores everything after container wipe!)
  let importedTotal = 0;
  const hasCloudData =
    Boolean(cloud.settings) ||
    cloud.tasks.length > 0 ||
    cloud.reports.length > 0 ||
    cloud.approvals.length > 0 ||
    cloud.integrations.length > 0;

  if (hasCloudData) {
    try {
      const importRes = await apiFetch("/api/sync/import", {
        method: "POST",
        body: cloud,
      });
      const c = importRes?.imported || {};
      importedTotal =
        (c.tasks || 0) +
        (c.steps || 0) +
        (c.reports || 0) +
        (c.approvals || 0) +
        (c.integrations || 0) +
        (c.settings ? 1 : 0);
    } catch (err) {
      console.error("Failed importing cloud data to backend:", err);
    }
  }

  // 3. Export Backend SQLite -> Cloud Firestore for any local records missing in cloud
  let pushedTotal = 0;
  try {
    const local = await apiFetch("/api/sync/export");
    const cloudTaskIds = new Set(cloud.tasks.map((t) => t.id));
    const cloudReportIds = new Set(cloud.reports.map((r) => r.id));
    const cloudApprovalIds = new Set(cloud.approvals.map((a) => a.id));
    const cloudIntIds = new Set(cloud.integrations.map((i) => i.id));

    if (!cloud.settings && local?.settings) {
      await syncSettingsToCloud(uid, local.settings);
      pushedTotal++;
    }

    if (Array.isArray(local?.tasks)) {
      for (const t of local.tasks) {
        if (!isSafeDocId(t.id)) continue;
        const steps = Array.isArray(local.stepsByTask?.[t.id]) ? local.stepsByTask[t.id] : [];
        const cloudTask = cloud.tasks.find((ct) => ct.id === t.id);
        const cloudStepCount = Array.isArray(cloud.stepsByTask?.[t.id])
          ? cloud.stepsByTask[t.id].length
          : 0;
        const cloudAdditionalCount = Array.isArray(cloudTask?.additional_instructions)
          ? cloudTask.additional_instructions.length
          : 0;
        const localAdditionalCount = Array.isArray(t.additional_instructions)
          ? t.additional_instructions.length
          : 0;
        const needsTaskPush =
          !cloudTaskIds.has(t.id) ||
          (cloudTask && cloudTask.status !== t.status) ||
          (cloudTask && Boolean(t.pending_intervention) !== Boolean(cloudTask.pending_intervention)) ||
          (cloudTask &&
            (t.intervention_history || []).length > (cloudTask.intervention_history || []).length) ||
          (cloudTask && (t.report_ids || []).length > (cloudTask.report_ids || []).length) ||
          localAdditionalCount > cloudAdditionalCount ||
          steps.length > cloudStepCount;
        if (needsTaskPush) {
          await syncTaskToCloud(uid, { ...t, steps });
          pushedTotal++;
        }
      }
    }

    if (Array.isArray(local?.reports)) {
      const missingReports = local.reports.filter((r) => r && isSafeDocId(r.id) && !cloudReportIds.has(r.id));
      if (missingReports.length > 0) {
        await syncReportsToCloud(uid, missingReports);
        pushedTotal += missingReports.length;
      }
    }

    if (Array.isArray(local?.approvals)) {
      for (const a of local.approvals) {
        if (!a || !isSafeDocId(a.id) || !isSafeDocId(a.task_id)) continue;
        const cloudAppr = cloud.approvals.find((ca) => ca.id === a.id);
        if (!cloudApprovalIds.has(a.id) || (cloudAppr && cloudAppr.status === "pending" && a.status !== "pending")) {
          try {
            await syncApprovalToCloud(uid, a);
            pushedTotal++;
          } catch (err) {
            handleFirestoreError(err, OperationType.WRITE, `users/${uid}/approvals/${a.id}`);
          }
        }
      }
    }

    if (Array.isArray(local?.integrations)) {
      for (const ig of local.integrations) {
        if (!ig || !isSafeDocId(ig.id)) continue;
        if (!cloudIntIds.has(ig.id)) {
          await syncIntegrationToCloud(uid, ig);
          pushedTotal++;
        }
      }
    }
  } catch (err) {
    console.error("Failed exporting local data to cloud:", err);
  }

  // 4. Automatically migrate un-synced SQLite screenshots into Cloud Firestore chunks
  // (backend short-circuits immediately with zero Firestore calls if daily quota is paused)
  let screenshotsMigration = null;
  try {
    screenshotsMigration = await migrateScreenshotsToCloud(false);
  } catch (err) {
    screenshotsMigration = {
      ok: false,
      error: err instanceof Error ? err.message : "Screenshot migration deferred.",
    };
  }

  return {
    status: "synced",
    imported: importedTotal,
    pushed: pushedTotal,
    screenshotsMigration,
  };
}
