import crypto from "node:crypto";
import { getFirebaseProjectConfig } from "./firebaseAuth.ts";
import * as store from "./store.ts";
import type { ScreenshotErrorCategory, TaskRecord } from "./types.ts";

export const SCREENSHOT_CHUNK_BYTES = 400 * 1024; // 409,600 bytes per Firestore chunk doc
export const MAX_SCREENSHOT_CHUNKS = 64;
export const MAX_SCREENSHOT_BYTES = 20_000_000;
const CHUNK_COMMIT_BATCH_SIZE = 4; // 4 x 400 KB raw (~2.13 MB base64) stays far below Firestore 10 MiB request limit

export type FirestoreErrorKind =
  | "quota_exceeded"
  | "auth_error"
  | "not_found"
  | "conflict"
  | "incomplete"
  | "corrupted"
  | "validation_error"
  | "transient"
  | "unknown";

export interface FirestoreUploadResult {
  ok: boolean;
  screenshotId: string;
  chunkCount: number;
  uploadedChunks: number;
  skippedChunks?: number;
  sha256: string;
  skippedDuplicate?: boolean;
  verified?: boolean;
  errorKind?: FirestoreErrorKind;
  errorCategory?: ScreenshotErrorCategory;
  errorMessage?: string;
  quotaResetAt?: string | null;
}

const confirmedTaskPaths = new Set<string>();

export function clearConfirmedTaskCache(): void {
  confirmedTaskPaths.clear();
}

/**
 * Computes the next midnight America/Los_Angeles (Pacific) reset instant as ISO-8601 UTC.
 * Firestore free-tier daily read/write quotas reset at midnight Pacific time.
 */
export function computeNextPacificMidnightIso(nowMs = Date.now()): string {
  const base = new Date(nowMs);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(base).map((p) => [p.type, p.value]));
  const y = Number(parts.year);
  const m = Number(parts.month);
  const d = Number(parts.day);
  const h = Number(parts.hour === "24" ? "0" : parts.hour);
  const min = Number(parts.minute);
  const sec = Number(parts.second);
  const secondsElapsedToday = h * 3600 + min * 60 + sec;
  const secondsUntilNextMidnight = Math.max(60, 86400 - secondsElapsedToday + 300); // +5 min buffer
  const approx = new Date(base.getTime() + secondsUntilNextMidnight * 1000);
  // Sanity-check year/month/day rolled cleanly without DST edge issues
  if (!Number.isFinite(approx.getTime()) || Number.isNaN(y + m + d)) {
    return new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
  }
  return approx.toISOString();
}

export interface FirestoreDownloadResult {
  ok: boolean;
  statusCode: number;
  buffer?: Buffer;
  mimeType?: string;
  sha256?: string;
  chunkCount?: number;
  sizeBytes?: number;
  screenshotId?: string;
  createdAtIso?: string;
  uploadStatus?: string;
  errorKind?: FirestoreErrorKind;
  errorMessage?: string;
}

export interface CloudScreenshotSummary {
  id: string;
  taskId: string;
  ownerId: string;
  stepIndex: number;
  filename: string;
  mimeType: string;
  originalSize: number;
  chunkSize: number;
  chunkCount: number;
  sha256: string;
  uploadStatus: string;
  uploadedChunks: number;
  createdAtIso: string;
}

export function filenameToScreenshotId(filename: string): string {
  const cleaned = String(filename || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 128);
  return cleaned || `shot_${Date.now()}`;
}

export function chunkIndexToId(chunkIndex: number): string {
  return `chunk_${String(chunkIndex).padStart(4, "0")}`;
}

function getFirestoreBasePaths(): {
  projectId: string;
  databaseId: string;
  docPrefix: string;
  documentsRootUrl: string;
  commitUrl: string;
} {
  const cfg = getFirebaseProjectConfig();
  const projectId = cfg.projectId;
  const databaseId = cfg.firestoreDatabaseId || "(default)";
  const docPrefix = `projects/${projectId}/databases/${databaseId}/documents`;
  const baseUrl = `https://firestore.googleapis.com/v1/${docPrefix}`;
  return {
    projectId,
    databaseId,
    docPrefix,
    documentsRootUrl: baseUrl,
    commitUrl: `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents:commit`,
  };
}

type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { timestampValue: string }
  | { stringValue: string }
  | { bytesValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

function toFirestoreValue(val: unknown): FirestoreValue {
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    const buf = Buffer.isBuffer(val) ? val : Buffer.from(val);
    return { bytesValue: buf.toString("base64") };
  }
  if (typeof val === "boolean") {
    return { booleanValue: val };
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return { integerValue: "0" };
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === "string") {
    return { stringValue: val };
  }
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.map((item) => toFirestoreValue(item)),
      },
    };
  }
  if (typeof val === "object") {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v === undefined || typeof v === "function") continue;
      fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function toFirestoreFields(obj: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || typeof v === "function") continue;
    fields[k] = toFirestoreValue(v);
  }
  return fields;
}

function fromFirestoreValue(v: FirestoreValue | undefined): unknown {
  if (!v || typeof v !== "object") return null;
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return Boolean(v.booleanValue);
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("timestampValue" in v) return String(v.timestampValue);
  if ("stringValue" in v) return String(v.stringValue);
  if ("bytesValue" in v) return Buffer.from(String(v.bytesValue || ""), "base64");
  if ("arrayValue" in v) {
    const arr = v.arrayValue?.values;
    return Array.isArray(arr) ? arr.map((item) => fromFirestoreValue(item)) : [];
  }
  if ("mapValue" in v) {
    const out: Record<string, unknown> = {};
    const fields = v.mapValue?.fields || {};
    for (const [k, val] of Object.entries(fields)) {
      out[k] = fromFirestoreValue(val);
    }
    return out;
  }
  return null;
}

function fromFirestoreFields(fields: Record<string, FirestoreValue> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields) return out;
  for (const [k, v] of Object.entries(fields)) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

interface FirestoreHttpError extends Error {
  httpStatus: number;
  firestoreStatus?: string;
  kind: FirestoreErrorKind;
  category: ScreenshotErrorCategory;
}

export function classifyFirestoreError(httpStatus: number, bodyText: string): {
  kind: FirestoreErrorKind;
  category: ScreenshotErrorCategory;
  firestoreStatus?: string;
  message: string;
} {
  let parsedStatus = "";
  let parsedMessage = "";
  try {
    const json = JSON.parse(bodyText) as
      | { error?: { status?: string; message?: string } }
      | Array<{ error?: { status?: string; message?: string } }>;
    const errObj = Array.isArray(json) ? json[0]?.error : json?.error;
    if (errObj) {
      parsedStatus = String(errObj.status || "");
      parsedMessage = String(errObj.message || "");
    }
  } catch {
    // Non-JSON error body
  }

  const combined = `${parsedStatus} ${parsedMessage} ${bodyText}`.toLowerCase();

  // Distinguish HARD daily free-tier quota exhaustion from temporary rate limiting
  const isDailyQuota =
    /free daily (write|read|delete) units/i.test(combined) ||
    /free tier database/i.test(combined) ||
    /quota exceeded for quota metric/i.test(combined) ||
    /daily.*quota/i.test(combined) ||
    /quota.*per day/i.test(combined) ||
    /write units per project/i.test(combined) ||
    /read units per project/i.test(combined);

  if (isDailyQuota) {
    return {
      kind: "quota_exceeded",
      category: "daily_quota_exhausted",
      firestoreStatus: parsedStatus || "RESOURCE_EXHAUSTED",
      message:
        parsedMessage ||
        "Free daily write units per project (free tier database) quota exceeded.",
    };
  }

  if (
    httpStatus === 429 ||
    parsedStatus === "RESOURCE_EXHAUSTED" ||
    /quota|resource_exhausted|rate limit|too many requests/i.test(combined)
  ) {
    return {
      kind: "quota_exceeded",
      category: "rate_limited",
      firestoreStatus: parsedStatus || "RESOURCE_EXHAUSTED",
      message:
        parsedMessage ||
        "Firestore rate limit reached temporarily. Will retry automatically with backoff.",
    };
  }

  if (httpStatus === 403 || parsedStatus === "PERMISSION_DENIED") {
    return {
      kind: "auth_error",
      category: "permission_denied",
      firestoreStatus: parsedStatus || "PERMISSION_DENIED",
      message:
        parsedMessage ||
        "Firestore permission denied. Verify account ownership and Firestore security rules.",
    };
  }

  if (httpStatus === 401 || parsedStatus === "UNAUTHENTICATED") {
    return {
      kind: "auth_error",
      category: "auth_error",
      firestoreStatus: parsedStatus || "UNAUTHENTICATED",
      message:
        parsedMessage ||
        "Firestore authentication failed or Google sign-in token expired. Please refresh your Google sign-in.",
    };
  }

  if (httpStatus === 404 || parsedStatus === "NOT_FOUND") {
    return {
      kind: "not_found",
      category: "unknown",
      firestoreStatus: parsedStatus || "NOT_FOUND",
      message: parsedMessage || "Requested document was not found in Cloud Firestore.",
    };
  }

  if (httpStatus === 409 || parsedStatus === "ALREADY_EXISTS" || parsedStatus === "ABORTED") {
    return {
      kind: "conflict",
      category: "unknown",
      firestoreStatus: parsedStatus || "ALREADY_EXISTS",
      message: parsedMessage || "Document conflict in Cloud Firestore.",
    };
  }

  if (httpStatus === 400 || parsedStatus === "INVALID_ARGUMENT" || parsedStatus === "FAILED_PRECONDITION") {
    return {
      kind: "validation_error",
      category: "validation_error",
      firestoreStatus: parsedStatus || "INVALID_ARGUMENT",
      message: parsedMessage || "Firestore rejected document schema or query.",
    };
  }

  if (httpStatus === 0 || httpStatus >= 500 || parsedStatus === "UNAVAILABLE" || parsedStatus === "DEADLINE_EXCEEDED") {
    return {
      kind: "transient",
      category: "network_transient",
      firestoreStatus: parsedStatus || `HTTP_${httpStatus}`,
      message: parsedMessage || `Temporary Firestore service error (HTTP ${httpStatus}).`,
    };
  }

  return {
    kind: "unknown",
    category: "unknown",
    firestoreStatus: parsedStatus || `HTTP_${httpStatus}`,
    message: parsedMessage || `Firestore request failed (HTTP ${httpStatus}).`,
  };
}

function makeFirestoreError(
  httpStatus: number,
  bodyText: string
): FirestoreHttpError {
  const info = classifyFirestoreError(httpStatus, bodyText);
  const err = new Error(info.message) as FirestoreHttpError;
  err.name = "FirestoreHttpError";
  err.httpStatus = httpStatus;
  err.firestoreStatus = info.firestoreStatus;
  err.kind = info.kind;
  err.category = info.category;
  return err;
}

async function fetchFirestoreJson<T>(
  url: string,
  idToken: string,
  options: { method?: "GET" | "POST" | "DELETE"; body?: unknown; timeoutMs?: number } = {},
  maxAttempts = 3
): Promise<T> {
  const method = options.method || "GET";
  const timeoutMs = options.timeoutMs ?? 20_000;

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${idToken}`,
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
      const text = await resp.text();
      if (!resp.ok) {
        const fsErr = makeFirestoreError(resp.status, text);
        // Do not retry non-transient errors (quota, auth, validation, 404, 409)
        if (fsErr.kind !== "transient" || attempt + 1 >= maxAttempts) {
          throw fsErr;
        }
        lastErr = fsErr;
      } else {
        return (text ? JSON.parse(text) : {}) as T;
      }
    } catch (err) {
      if (err && typeof err === "object" && "kind" in err) {
        const fsErr = err as FirestoreHttpError;
        if (fsErr.kind !== "transient" || attempt + 1 >= maxAttempts) {
          throw fsErr;
        }
        lastErr = fsErr;
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        const transientErr = new Error(
          `Network interruption communicating with Cloud Firestore: ${msg}`
        ) as FirestoreHttpError;
        transientErr.httpStatus = 0;
        transientErr.kind = "transient";
        transientErr.category = "network_transient";
        if (attempt + 1 >= maxAttempts) {
          throw transientErr;
        }
        lastErr = transientErr;
      }
    } finally {
      clearTimeout(timer);
    }

    // Exponential backoff with jitter for transient errors only
    const baseDelay = 300 * Math.pow(3, attempt);
    const jitter = Math.floor(Math.random() * 150);
    await new Promise((r) => setTimeout(r, baseDelay + jitter));
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error("Failed communicating with Cloud Firestore.");
}

async function getFirestoreDoc(
  relativeDocPath: string,
  idToken: string
): Promise<Record<string, unknown> | null> {
  const { documentsRootUrl } = getFirestoreBasePaths();
  try {
    const doc = await fetchFirestoreJson<{ fields?: Record<string, FirestoreValue> }>(
      `${documentsRootUrl}/${relativeDocPath}`,
      idToken,
      { method: "GET" },
      2
    );
    return fromFirestoreFields(doc.fields);
  } catch (err) {
    if (err && typeof err === "object" && "kind" in err && (err as FirestoreHttpError).kind === "not_found") {
      return null;
    }
    throw err;
  }
}

async function commitWrites(
  idToken: string,
  writes: Array<Record<string, unknown>>
): Promise<void> {
  if (writes.length === 0) return;
  const { commitUrl } = getFirestoreBasePaths();
  await fetchFirestoreJson(
    commitUrl,
    idToken,
    {
      method: "POST",
      body: { writes },
      timeoutMs: 35_000,
    },
    3
  );
}

async function commitWrite(
  idToken: string,
  write: Record<string, unknown>
): Promise<void> {
  await commitWrites(idToken, [write]);
}

function sanitizeJsonValueForTask(val: unknown, depth = 0): unknown {
  if (depth > 3) return null;
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    if (val.startsWith("data:image/")) return "";
    return val.slice(0, 1200);
  }
  if (Array.isArray(val)) {
    return val.slice(0, 30).map((item) => sanitizeJsonValueForTask(item, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (count >= 30) break;
      if (v === undefined || typeof v === "function") continue;
      const safeKey = String(k).slice(0, 64);
      if (!safeKey) continue;
      out[safeKey] = sanitizeJsonValueForTask(v, depth + 1);
      count++;
    }
    return out;
  }
  return String(val).slice(0, 300);
}

function buildRestTaskDocObject(firebaseUid: string, task: TaskRecord): Record<string, unknown> {
  const validStatuses = new Set([
    "planning",
    "running",
    "waiting_for_approval",
    "awaiting_decision",
    "paused",
    "resuming",
    "completed",
    "partial",
    "failed",
    "cancelled",
  ]);
  const status = validStatuses.has(task.status) ? task.status : "running";
  const plan = Array.isArray(task.plan)
    ? task.plan.slice(0, 50).map((item) => sanitizeJsonValueForTask(item, 1))
    : [];
  const extractedRecords = Array.isArray(task.extracted_records)
    ? task.extracted_records.slice(0, 100).map((r) => sanitizeJsonValueForTask(r, 0))
    : [];
  const reportIds = Array.isArray(task.report_ids)
    ? task.report_ids.slice(0, 100).map((v) => String(v).slice(0, 128)).filter(Boolean)
    : [];
  const logs = Array.isArray(task.logs)
    ? task.logs.slice(-200).map((v) => String(v).slice(0, 500))
    : [];
  const requestedFields = Array.isArray(task.requested_fields)
    ? task.requested_fields.slice(0, 50).map((v) => String(v).slice(0, 100))
    : [];
  const additionalInstructions = Array.isArray(task.additional_instructions)
    ? task.additional_instructions
        .slice(-100)
        .filter((item) => item && typeof item.text === "string" && item.text.trim())
        .map((item) => ({
          id: String(item.id || `${Date.now()}`).slice(0, 128),
          text: String(item.text).slice(0, 2000),
          created_at: String(item.created_at || new Date().toISOString()).slice(0, 64),
        }))
    : [];

  return {
    id: task.id,
    ownerId: firebaseUid,
    shortTitle: String(task.short_title || "").slice(0, 120),
    instruction: String(task.instruction || "Autonomous browser task").slice(0, 4000) || "Autonomous browser task",
    additionalInstructions,
    targetUrl: String(task.target_url || "").slice(0, 2048),
    objective: String(task.objective || "").slice(0, 2000),
    status,
    plan,
    currentStepIndex: Math.min(Math.max(Math.round(Number(task.current_step_index ?? 0)), 0), 500),
    currentUrl: String(task.current_url || "").slice(0, 2048),
    maxSteps: Math.min(Math.max(Math.round(Number(task.max_steps ?? 15)), 1), 200),
    manualTakeover: Boolean(task.manual_takeover),
    createdAtIso: String(task.created_at || new Date().toISOString()).slice(0, 64),
    startedAtIso: String(task.started_at || "").slice(0, 64),
    completedAtIso: String(task.completed_at || "").slice(0, 64),
    elapsedMs: Math.min(Math.max(Math.round(Number(task.elapsed_ms ?? 0)), 0), 86400000),
    taskTimeoutMs: Math.min(Math.max(Math.round(Number(task.task_timeout_ms ?? 600000)), 0), 86400000),
    approvalWaitMs: Math.min(Math.max(Math.round(Number(task.approval_wait_ms ?? 0)), 0), 86400000),
    modelName: String(task.model_name || "").slice(0, 128),
    extractedRecords,
    reportIds,
    errorStage: String(task.error_stage || "").slice(0, 200),
    errorMessage: String(task.error_message || "").slice(0, 2000),
    logs,
    researchMode: String(task.research_mode || "general").slice(0, 40) || "general",
    requestedFields,
  };
}

export async function ensureTaskExistsInFirestore(params: {
  idToken: string;
  firebaseUid: string;
  taskId: string;
}): Promise<void> {
  const relPath = `users/${params.firebaseUid}/tasks/${params.taskId}`;
  if (confirmedTaskPaths.has(relPath)) return;

  const existing = await getFirestoreDoc(relPath, params.idToken);
  if (existing) {
    confirmedTaskPaths.add(relPath);
    return;
  }

  const task = store.getTask(params.taskId);
  if (!task) {
    throw new Error(`Task ${params.taskId} not found in local database.`);
  }

  const { docPrefix } = getFirestoreBasePaths();
  const docObj = buildRestTaskDocObject(params.firebaseUid, task);
  try {
    await commitWrite(params.idToken, {
      update: {
        name: `${docPrefix}/${relPath}`,
        fields: toFirestoreFields(docObj),
      },
      currentDocument: { exists: false },
      updateTransforms: [
        { fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" },
        { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" },
      ],
    });
    confirmedTaskPaths.add(relPath);
  } catch (err) {
    // Another concurrent sync may have created the parent task right before us
    if (err && typeof err === "object" && "kind" in err && (err as FirestoreHttpError).kind === "conflict") {
      confirmedTaskPaths.add(relPath);
      return;
    }
    throw err;
  }
}

async function upsertChunkDoc(params: {
  idToken: string;
  docName: string;
  firebaseUid: string;
  taskId: string;
  screenshotId: string;
  chunkId: string;
  chunkIndex: number;
  chunkCount: number;
  chunkBuffer: Buffer;
  chunkSha256: string;
}): Promise<void> {
  const createFields = toFirestoreFields({
    id: params.chunkId,
    screenshotId: params.screenshotId,
    taskId: params.taskId,
    ownerId: params.firebaseUid,
    chunkIndex: params.chunkIndex,
    chunkCount: params.chunkCount,
    byteLength: params.chunkBuffer.length,
    sha256: params.chunkSha256,
    data: params.chunkBuffer,
  });

  try {
    await commitWrite(params.idToken, {
      update: {
        name: params.docName,
        fields: createFields,
      },
      currentDocument: { exists: false },
      updateTransforms: [
        { fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" },
        { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" },
      ],
    });
  } catch (err) {
    if (err && typeof err === "object" && "kind" in err && (err as FirestoreHttpError).kind === "conflict") {
      const updateFields = toFirestoreFields({
        chunkIndex: params.chunkIndex,
        chunkCount: params.chunkCount,
        byteLength: params.chunkBuffer.length,
        sha256: params.chunkSha256,
        data: params.chunkBuffer,
      });
      await commitWrite(params.idToken, {
        update: {
          name: params.docName,
          fields: updateFields,
        },
        updateMask: {
          fieldPaths: ["chunkIndex", "chunkCount", "byteLength", "sha256", "data"],
        },
        currentDocument: { exists: true },
        updateTransforms: [
          { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" },
        ],
      });
      return;
    }
    throw err;
  }
}

export async function uploadScreenshotToFirestore(params: {
  idToken: string;
  firebaseUid: string;
  taskId: string;
  filename: string;
  buffer: Buffer;
  mimeType: string;
  stepIndex?: number | null;
  createdAtIso?: string;
  forceReupload?: boolean;
}): Promise<FirestoreUploadResult> {
  const filename = String(params.filename || "").trim();
  const screenshotId = filenameToScreenshotId(filename);
  const totalBytes = params.buffer?.length ?? 0;

  if (!params.buffer || totalBytes === 0) {
    return {
      ok: false,
      screenshotId,
      chunkCount: 0,
      uploadedChunks: 0,
      sha256: "",
      errorKind: "validation_error",
      errorMessage: "Screenshot image buffer is empty.",
    };
  }
  if (totalBytes > MAX_SCREENSHOT_BYTES) {
    return {
      ok: false,
      screenshotId,
      chunkCount: 0,
      uploadedChunks: 0,
      sha256: "",
      errorKind: "validation_error",
      errorMessage: `Screenshot exceeds 20 MB Firestore limit (${totalBytes} bytes).`,
    };
  }

  const chunkCount = Math.ceil(totalBytes / SCREENSHOT_CHUNK_BYTES);
  if (chunkCount > MAX_SCREENSHOT_CHUNKS) {
    return {
      ok: false,
      screenshotId,
      chunkCount,
      uploadedChunks: 0,
      sha256: "",
      errorKind: "validation_error",
      errorMessage: `Screenshot requires ${chunkCount} chunks, exceeding maximum of ${MAX_SCREENSHOT_CHUNKS}.`,
    };
  }

  const sha256 = crypto.createHash("sha256").update(params.buffer).digest("hex");
  const normalizedMime =
    params.mimeType === "image/jpeg" || params.mimeType === "image/webp"
      ? params.mimeType
      : "image/png";
  const safeStepIndex = Math.min(
    Math.max(Math.round(typeof params.stepIndex === "number" ? params.stepIndex : 0), 0),
    500
  );
  const createdAtIso = String(params.createdAtIso || new Date().toISOString()).slice(0, 64);

  const { docPrefix } = getFirestoreBasePaths();
  const relScreenshotPath = `users/${params.firebaseUid}/tasks/${params.taskId}/screenshots/${screenshotId}`;
  const screenshotDocName = `${docPrefix}/${relScreenshotPath}`;
  let existingChunkHashes = new Map<number, { sha256: string; byteLength: number }>();

  try {
    await ensureTaskExistsInFirestore({
      idToken: params.idToken,
      firebaseUid: params.firebaseUid,
      taskId: params.taskId,
    });

    const existingMeta = await getFirestoreDoc(relScreenshotPath, params.idToken);
    if (
      existingMeta &&
      !params.forceReupload &&
      existingMeta.uploadStatus === "complete" &&
      existingMeta.sha256 === sha256 &&
      Number(existingMeta.originalSize) === totalBytes &&
      Number(existingMeta.chunkCount) === chunkCount &&
      Number(existingMeta.uploadedChunks) === chunkCount
    ) {
      return {
        ok: true,
        screenshotId,
        chunkCount,
        uploadedChunks: chunkCount,
        skippedChunks: chunkCount,
        sha256,
        skippedDuplicate: true,
        verified: true,
      };
    }

    // If resuming an incomplete upload with the same SHA-256, inspect existing chunks once
    // to skip already-uploaded chunks and conserve Firestore write units.
    if (
      existingMeta &&
      !params.forceReupload &&
      existingMeta.sha256 === sha256 &&
      Number(existingMeta.chunkCount) === chunkCount
    ) {
      try {
        const existingChunks = await runOwnerScopedQuery(params.idToken, relScreenshotPath, {
          from: [{ collectionId: "chunks" }],
          select: {
            fields: [
              { fieldPath: "chunkIndex" },
              { fieldPath: "sha256" },
              { fieldPath: "byteLength" },
            ],
          },
          where: {
            compositeFilter: {
              op: "AND",
              filters: [
                {
                  fieldFilter: {
                    field: { fieldPath: "ownerId" },
                    op: "EQUAL",
                    value: { stringValue: params.firebaseUid },
                  },
                },
                {
                  fieldFilter: {
                    field: { fieldPath: "taskId" },
                    op: "EQUAL",
                    value: { stringValue: params.taskId },
                  },
                },
                {
                  fieldFilter: {
                    field: { fieldPath: "screenshotId" },
                    op: "EQUAL",
                    value: { stringValue: screenshotId },
                  },
                },
              ],
            },
          },
          limit: chunkCount + 2,
        });
        for (const ch of existingChunks) {
          const ci = Number(ch.chunkIndex);
          if (Number.isInteger(ci) && ci >= 0 && ci < chunkCount) {
            existingChunkHashes.set(ci, {
              sha256: String(ch.sha256 || ""),
              byteLength: Number(ch.byteLength || 0),
            });
          }
        }
      } catch {
        // Non-fatal: proceed to upload chunks normally
      }
    }

    if (!existingMeta) {
      await commitWrite(params.idToken, {
        update: {
          name: screenshotDocName,
          fields: toFirestoreFields({
            id: screenshotId,
            taskId: params.taskId,
            ownerId: params.firebaseUid,
            stepIndex: safeStepIndex,
            filename,
            mimeType: normalizedMime,
            originalSize: totalBytes,
            chunkSize: SCREENSHOT_CHUNK_BYTES,
            chunkCount,
            sha256,
            uploadStatus: "uploading",
            uploadedChunks: 0,
            createdAtIso,
          }),
        },
        currentDocument: { exists: false },
        updateTransforms: [
          { fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" },
          { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" },
        ],
      });
    } else if (existingMeta.uploadStatus !== "uploading" || existingMeta.sha256 !== sha256) {
      await commitWrite(params.idToken, {
        update: {
          name: screenshotDocName,
          fields: toFirestoreFields({
            stepIndex: safeStepIndex,
            mimeType: normalizedMime,
            originalSize: totalBytes,
            chunkSize: SCREENSHOT_CHUNK_BYTES,
            chunkCount,
            sha256,
            uploadStatus: "uploading",
            uploadedChunks: 0,
          }),
        },
        updateMask: {
          fieldPaths: [
            "stepIndex",
            "mimeType",
            "originalSize",
            "chunkSize",
            "chunkCount",
            "sha256",
            "uploadStatus",
            "uploadedChunks",
          ],
        },
        currentDocument: { exists: true },
        updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
      });
    }
  } catch (err) {
    const fsErr = err as Partial<FirestoreHttpError>;
    const category: ScreenshotErrorCategory = fsErr.category || "unknown";
    return {
      ok: false,
      screenshotId,
      chunkCount,
      uploadedChunks: 0,
      sha256,
      errorKind: fsErr.kind || "unknown",
      errorCategory: category,
      errorMessage: err instanceof Error ? err.message : "Failed preparing screenshot metadata in Firestore.",
      quotaResetAt: category === "daily_quota_exhausted" ? computeNextPacificMidnightIso() : null,
    };
  }

  let uploadedChunks = 0;
  let skippedChunks = 0;
  try {
    const pendingWrites: Array<{
      index: number;
      chunkId: string;
      docName: string;
      chunkBuf: Buffer;
      chunkSha: string;
    }> = [];

    for (let i = 0; i < chunkCount; i++) {
      const start = i * SCREENSHOT_CHUNK_BYTES;
      const end = Math.min(start + SCREENSHOT_CHUNK_BYTES, totalBytes);
      const chunkBuf = params.buffer.subarray(start, end);
      const chunkSha = crypto.createHash("sha256").update(chunkBuf).digest("hex");
      const prevChunk = existingChunkHashes.get(i);
      if (
        !params.forceReupload &&
        prevChunk &&
        prevChunk.sha256 === chunkSha &&
        prevChunk.byteLength === chunkBuf.length
      ) {
        uploadedChunks++;
        skippedChunks++;
        continue;
      }
      const chunkId = chunkIndexToId(i);
      pendingWrites.push({
        index: i,
        chunkId,
        docName: `${screenshotDocName}/chunks/${chunkId}`,
        chunkBuf,
        chunkSha,
      });
    }

    // Batch chunk creates where possible to reduce round-trips while staying well under 10 MiB commit limit
    for (let i = 0; i < pendingWrites.length; i += CHUNK_COMMIT_BATCH_SIZE) {
      const slice = pendingWrites.slice(i, i + CHUNK_COMMIT_BATCH_SIZE);
      const writes = slice.map((item) => ({
        update: {
          name: item.docName,
          fields: toFirestoreFields({
            id: item.chunkId,
            screenshotId,
            taskId: params.taskId,
            ownerId: params.firebaseUid,
            chunkIndex: item.index,
            chunkCount,
            byteLength: item.chunkBuf.length,
            sha256: item.chunkSha,
            data: item.chunkBuf,
          }),
        },
        currentDocument: { exists: false },
        updateTransforms: [
          { fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" },
          { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" },
        ],
      }));
      try {
        await commitWrites(params.idToken, writes);
        uploadedChunks += slice.length;
      } catch (batchErr) {
        const bFsErr = batchErr as Partial<FirestoreHttpError>;
        // If batch failed because one or more chunks already existed, fall back to individual upsert for this slice only.
        if (bFsErr.kind === "conflict") {
          for (const item of slice) {
            await upsertChunkDoc({
              idToken: params.idToken,
              docName: item.docName,
              firebaseUid: params.firebaseUid,
              taskId: params.taskId,
              screenshotId,
              chunkId: item.chunkId,
              chunkIndex: item.index,
              chunkCount,
              chunkBuffer: item.chunkBuf,
              chunkSha256: item.chunkSha,
            });
            uploadedChunks++;
          }
        } else {
          throw batchErr;
        }
      }
    }

    if (uploadedChunks !== chunkCount) {
      throw Object.assign(
        new Error(`Chunk count verification failed (${uploadedChunks}/${chunkCount}).`),
        { kind: "incomplete" as FirestoreErrorKind, category: "incomplete" as ScreenshotErrorCategory }
      );
    }

    // All chunks uploaded and counted; atomically mark the screenshot complete
    await commitWrite(params.idToken, {
      update: {
        name: screenshotDocName,
        fields: toFirestoreFields({
          uploadStatus: "complete",
          uploadedChunks: chunkCount,
        }),
      },
      updateMask: {
        fieldPaths: ["uploadStatus", "uploadedChunks"],
      },
      currentDocument: { exists: true },
      updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
    });

    return {
      ok: true,
      screenshotId,
      chunkCount,
      uploadedChunks: chunkCount,
      skippedChunks,
      sha256,
      verified: true,
    };
  } catch (err) {
    const fsErr = err as Partial<FirestoreHttpError>;
    const kind: FirestoreErrorKind = fsErr.kind || "unknown";
    const category: ScreenshotErrorCategory = fsErr.category || "unknown";

    // CRITICAL QUOTA OPTIMIZATION: Never issue an extra failure-status write when quota or auth failed!
    if (
      kind !== "quota_exceeded" &&
      kind !== "auth_error" &&
      category !== "daily_quota_exhausted" &&
      category !== "rate_limited"
    ) {
      try {
        await commitWrite(params.idToken, {
          update: {
            name: screenshotDocName,
            fields: toFirestoreFields({
              uploadStatus: "failed",
              uploadedChunks,
            }),
          },
          updateMask: {
            fieldPaths: ["uploadStatus", "uploadedChunks"],
          },
          currentDocument: { exists: true },
          updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
        });
      } catch {
        // Best-effort failure status marker
      }
    }

    return {
      ok: false,
      screenshotId,
      chunkCount,
      uploadedChunks,
      skippedChunks,
      sha256,
      errorKind: kind,
      errorCategory: category,
      errorMessage:
        err instanceof Error
          ? err.message
          : `Screenshot chunk upload failed after ${uploadedChunks}/${chunkCount} chunks.`,
      quotaResetAt: category === "daily_quota_exhausted" ? computeNextPacificMidnightIso() : null,
    };
  }
}

async function runOwnerScopedQuery(
  idToken: string,
  parentRelativePath: string,
  structuredQuery: Record<string, unknown>
): Promise<Array<Record<string, unknown>>> {
  const { documentsRootUrl } = getFirestoreBasePaths();
  const url = `${documentsRootUrl}/${parentRelativePath}:runQuery`;
  const rows = await fetchFirestoreJson<
    Array<{ document?: { name: string; fields?: Record<string, FirestoreValue> } }>
  >(
    url,
    idToken,
    {
      method: "POST",
      body: { structuredQuery },
      timeoutMs: 25_000,
    },
    3
  );

  const docs: Array<Record<string, unknown>> = [];
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (row?.document?.fields) {
        docs.push(fromFirestoreFields(row.document.fields));
      }
    }
  }
  return docs;
}

export async function listTaskScreenshotsInFirestore(params: {
  idToken: string;
  firebaseUid: string;
  taskId: string;
}): Promise<CloudScreenshotSummary[]> {
  const parentPath = `users/${params.firebaseUid}/tasks/${params.taskId}`;
  const rawDocs = await runOwnerScopedQuery(params.idToken, parentPath, {
    from: [{ collectionId: "screenshots" }],
    where: {
      compositeFilter: {
        op: "AND",
        filters: [
          {
            fieldFilter: {
              field: { fieldPath: "ownerId" },
              op: "EQUAL",
              value: { stringValue: params.firebaseUid },
            },
          },
          {
            fieldFilter: {
              field: { fieldPath: "taskId" },
              op: "EQUAL",
              value: { stringValue: params.taskId },
            },
          },
        ],
      },
    },
    limit: 200,
  });

  return rawDocs
    .map((d) => ({
      id: String(d.id || ""),
      taskId: String(d.taskId || params.taskId),
      ownerId: String(d.ownerId || params.firebaseUid),
      stepIndex: Number(d.stepIndex ?? 0),
      filename: String(d.filename || ""),
      mimeType: String(d.mimeType || "image/png"),
      originalSize: Number(d.originalSize ?? 0),
      chunkSize: Number(d.chunkSize ?? SCREENSHOT_CHUNK_BYTES),
      chunkCount: Number(d.chunkCount ?? 0),
      sha256: String(d.sha256 || ""),
      uploadStatus: String(d.uploadStatus || "uploading"),
      uploadedChunks: Number(d.uploadedChunks ?? 0),
      createdAtIso: String(d.createdAtIso || ""),
    }))
    .sort((a, b) => a.stepIndex - b.stepIndex);
}

export async function downloadScreenshotFromFirestore(params: {
  idToken: string;
  firebaseUid: string;
  taskId: string;
  filename: string;
}): Promise<FirestoreDownloadResult> {
  const screenshotId = filenameToScreenshotId(params.filename);
  const relPath = `users/${params.firebaseUid}/tasks/${params.taskId}/screenshots/${screenshotId}`;

  let meta: Record<string, unknown> | null;
  try {
    meta = await getFirestoreDoc(relPath, params.idToken);
  } catch (err) {
    const fsErr = err as Partial<FirestoreHttpError>;
    const statusCode =
      fsErr.kind === "auth_error"
        ? 401
        : fsErr.kind === "quota_exceeded"
          ? 429
          : 502;
    return {
      ok: false,
      statusCode,
      screenshotId,
      errorKind: fsErr.kind || "unknown",
      errorMessage: err instanceof Error ? err.message : "Failed reading screenshot metadata from Firestore.",
    };
  }

  if (!meta) {
    return {
      ok: false,
      statusCode: 404,
      screenshotId,
      errorKind: "not_found",
      errorMessage: "Screenshot was not found in Cloud Firestore.",
    };
  }

  const uploadStatus = String(meta.uploadStatus || "");
  const chunkCount = Number(meta.chunkCount || 0);
  const uploadedChunks = Number(meta.uploadedChunks || 0);
  const originalSize = Number(meta.originalSize || 0);
  const expectedSha256 = String(meta.sha256 || "");
  const mimeType = String(meta.mimeType || "image/png");
  const createdAtIso = String(meta.createdAtIso || "");

  if (uploadStatus !== "complete") {
    return {
      ok: false,
      statusCode: 409,
      screenshotId,
      uploadStatus,
      chunkCount,
      errorKind: "incomplete",
      errorMessage: `Cloud screenshot upload is incomplete (status: ${uploadStatus || "unknown"}, ${uploadedChunks}/${chunkCount} chunks).`,
    };
  }

  if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > MAX_SCREENSHOT_CHUNKS) {
    return {
      ok: false,
      statusCode: 422,
      screenshotId,
      uploadStatus,
      errorKind: "corrupted",
      errorMessage: "Cloud screenshot metadata contains an invalid chunk count.",
    };
  }

  let chunkDocs: Array<Record<string, unknown>> = [];
  try {
    chunkDocs = await runOwnerScopedQuery(params.idToken, relPath, {
      from: [{ collectionId: "chunks" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            {
              fieldFilter: {
                field: { fieldPath: "ownerId" },
                op: "EQUAL",
                value: { stringValue: params.firebaseUid },
              },
            },
            {
              fieldFilter: {
                field: { fieldPath: "taskId" },
                op: "EQUAL",
                value: { stringValue: params.taskId },
              },
            },
            {
              fieldFilter: {
                field: { fieldPath: "screenshotId" },
                op: "EQUAL",
                value: { stringValue: screenshotId },
              },
            },
          ],
        },
      },
      limit: chunkCount + 5,
    });
  } catch (err) {
    const fsErr = err as Partial<FirestoreHttpError>;
    // Fallback to deterministic chunk GETs if query fails due to query/index constraints
    if (fsErr.kind === "validation_error") {
      try {
        const fetched = await Promise.all(
          Array.from({ length: chunkCount }, (_, i) =>
            getFirestoreDoc(`${relPath}/chunks/${chunkIndexToId(i)}`, params.idToken)
          )
        );
        chunkDocs = fetched.filter((d): d is Record<string, unknown> => d !== null);
      } catch (getErr) {
        const getFsErr = getErr as Partial<FirestoreHttpError>;
        return {
          ok: false,
          statusCode: getFsErr.kind === "quota_exceeded" ? 429 : getFsErr.kind === "auth_error" ? 401 : 502,
          screenshotId,
          errorKind: getFsErr.kind || "unknown",
          errorMessage: getErr instanceof Error ? getErr.message : "Failed retrieving screenshot chunks.",
        };
      }
    } else {
      return {
        ok: false,
        statusCode: fsErr.kind === "quota_exceeded" ? 429 : fsErr.kind === "auth_error" ? 401 : 502,
        screenshotId,
        errorKind: fsErr.kind || "unknown",
        errorMessage: err instanceof Error ? err.message : "Failed querying screenshot chunks.",
      };
    }
  }

  chunkDocs.sort((a, b) => Number(a.chunkIndex ?? -1) - Number(b.chunkIndex ?? -1));

  if (chunkDocs.length !== chunkCount) {
    return {
      ok: false,
      statusCode: 409,
      screenshotId,
      uploadStatus,
      chunkCount,
      errorKind: "incomplete",
      errorMessage: `Missing screenshot chunks in Cloud Firestore (expected ${chunkCount}, found ${chunkDocs.length}).`,
    };
  }

  const orderedBuffers: Buffer[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const doc = chunkDocs[i];
    if (Number(doc.chunkIndex) !== i) {
      return {
        ok: false,
        statusCode: 422,
        screenshotId,
        errorKind: "corrupted",
        errorMessage: `Screenshot chunk sequence mismatch at index ${i}.`,
      };
    }
    const rawData = doc.data;
    const chunkBuf = Buffer.isBuffer(rawData)
      ? rawData
      : rawData instanceof Uint8Array
        ? Buffer.from(rawData)
        : null;
    if (!chunkBuf || chunkBuf.length === 0) {
      return {
        ok: false,
        statusCode: 422,
        screenshotId,
        errorKind: "corrupted",
        errorMessage: `Screenshot chunk ${i} contains empty binary data.`,
      };
    }
    if (chunkBuf.length !== Number(doc.byteLength)) {
      return {
        ok: false,
        statusCode: 422,
        screenshotId,
        errorKind: "corrupted",
        errorMessage: `Screenshot chunk ${i} byte length verification failed.`,
      };
    }
    const actualChunkSha = crypto.createHash("sha256").update(chunkBuf).digest("hex");
    if (actualChunkSha !== String(doc.sha256 || "")) {
      return {
        ok: false,
        statusCode: 422,
        screenshotId,
        errorKind: "corrupted",
        errorMessage: `Screenshot chunk ${i} SHA-256 checksum failed.`,
      };
    }
    orderedBuffers.push(chunkBuf);
  }

  const reconstructed = Buffer.concat(orderedBuffers);
  if (reconstructed.length !== originalSize) {
    return {
      ok: false,
      statusCode: 422,
      screenshotId,
      errorKind: "corrupted",
      errorMessage: `Reconstructed screenshot size mismatch (${reconstructed.length} vs ${originalSize} bytes).`,
    };
  }

  const actualSha256 = crypto.createHash("sha256").update(reconstructed).digest("hex");
  if (actualSha256 !== expectedSha256) {
    return {
      ok: false,
      statusCode: 422,
      screenshotId,
      errorKind: "corrupted",
      errorMessage: "Reconstructed screenshot failed SHA-256 integrity validation.",
    };
  }

  return {
    ok: true,
    statusCode: 200,
    buffer: reconstructed,
    mimeType,
    sha256: actualSha256,
    chunkCount,
    sizeBytes: originalSize,
    screenshotId,
    createdAtIso,
    uploadStatus,
  };
}

export async function deleteTaskScreenshotsFromFirestore(params: {
  idToken: string;
  firebaseUid: string;
  taskId: string;
}): Promise<{ deletedScreenshots: number; deletedChunks: number }> {
  let deletedScreenshots = 0;
  let deletedChunks = 0;
  const { docPrefix, commitUrl } = getFirestoreBasePaths();

  const summaries = await listTaskScreenshotsInFirestore(params);
  const deleteNames: string[] = [];

  for (const shot of summaries) {
    const shotRel = `users/${params.firebaseUid}/tasks/${params.taskId}/screenshots/${shot.id}`;
    const chunks = await runOwnerScopedQuery(params.idToken, shotRel, {
      from: [{ collectionId: "chunks" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            {
              fieldFilter: {
                field: { fieldPath: "ownerId" },
                op: "EQUAL",
                value: { stringValue: params.firebaseUid },
              },
            },
            {
              fieldFilter: {
                field: { fieldPath: "taskId" },
                op: "EQUAL",
                value: { stringValue: params.taskId },
              },
            },
            {
              fieldFilter: {
                field: { fieldPath: "screenshotId" },
                op: "EQUAL",
                value: { stringValue: shot.id },
              },
            },
          ],
        },
      },
      limit: 100,
    }).catch(() => []);

    if (chunks.length > 0) {
      for (const ch of chunks) {
        const chunkId = String(ch.id || "");
        if (chunkId) {
          deleteNames.push(`${docPrefix}/${shotRel}/chunks/${chunkId}`);
          deletedChunks++;
        }
      }
    } else if (shot.chunkCount > 0) {
      for (let i = 0; i < shot.chunkCount; i++) {
        deleteNames.push(`${docPrefix}/${shotRel}/chunks/${chunkIndexToId(i)}`);
        deletedChunks++;
      }
    }
    deleteNames.push(`${docPrefix}/${shotRel}`);
    deletedScreenshots++;
  }

  // Batch deletes in groups of 50
  for (let i = 0; i < deleteNames.length; i += 50) {
    const batch = deleteNames.slice(i, i + 50).map((name) => ({ delete: name }));
    await fetchFirestoreJson(
      commitUrl,
      params.idToken,
      {
        method: "POST",
        body: { writes: batch },
        timeoutMs: 25_000,
      },
      2
    );
  }

  return { deletedScreenshots, deletedChunks };
}
