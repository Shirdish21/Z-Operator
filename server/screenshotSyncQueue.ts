import { getValidUserFirebaseToken } from "./firebaseContext.ts";
import {
  computeNextPacificMidnightIso,
  uploadScreenshotToFirestore,
  type FirestoreUploadResult,
} from "./firestoreScreenshots.ts";
import * as store from "./store.ts";
import type { ScreenshotCloudStatus, ScreenshotErrorCategory, ScreenshotSyncQueueState } from "./types.ts";

export interface SyncStatusEvent {
  ownerId: string;
  taskId?: string;
  summary: ReturnType<typeof store.getScreenshotSyncSummaryForOwner>;
}

export interface ProcessQueueResult {
  ok: boolean;
  blocked_by_quota: boolean;
  paused: boolean;
  halted_reason: string | null;
  error_category: ScreenshotErrorCategory | null;
  resume_after: string | null;
  total_checked: number;
  migrated: number;
  skipped: number;
  failed: number;
  quota_exceeded: number;
  deferred_backoff: number;
  summary: ReturnType<typeof store.getScreenshotSyncSummaryForOwner>;
  results: Array<{
    task_id: string;
    filename: string;
    status: string;
    error_category?: ScreenshotErrorCategory | null;
    chunk_count?: number;
    sha256?: string;
    error?: string;
  }>;
}

type StatusListener = (event: SyncStatusEvent) => void;

const activeOwnerRuns = new Map<string, Promise<ProcessQueueResult>>();
let statusListener: StatusListener | null = null;
let schedulerTimer: NodeJS.Timeout | null = null;

export function setScreenshotSyncStatusListener(listener: StatusListener | null): void {
  statusListener = listener;
}

function emitStatus(ownerId: string, taskId?: string): ReturnType<typeof store.getScreenshotSyncSummaryForOwner> {
  const summary = store.getScreenshotSyncSummaryForOwner(ownerId);
  if (statusListener) {
    try {
      statusListener({ ownerId, taskId, summary });
    } catch {
      // Never let listener failures interfere with sync queue or task execution
    }
  }
  return summary;
}

/**
 * Exponential backoff with bounded jitter for temporary network errors and rate limits.
 * Never used for hard daily quota exhaustion.
 */
export function computeRetryBackoffMs(retryCount: number, category: ScreenshotErrorCategory): number {
  const clamped = Math.min(Math.max(0, Math.floor(retryCount)), 8);
  const baseMs = category === "rate_limited" ? 15_000 : 5_000;
  const maxMs = category === "rate_limited" ? 15 * 60_000 : 10 * 60_000;
  const exp = Math.min(maxMs, baseMs * Math.pow(2, clamped));
  const jitter = Math.floor(Math.random() * Math.min(5_000, exp * 0.25));
  return exp + jitter;
}

/**
 * Returns the persisted queue pause state, automatically clearing an expired pause
 * once its resume_after window (e.g. midnight Pacific daily quota reset) has passed.
 */
export function getEffectiveQueueState(ownerId: string, nowMs = Date.now()): ScreenshotSyncQueueState {
  const state = store.getScreenshotSyncState(ownerId);
  if (state.paused && state.resume_after) {
    const resumeMs = Date.parse(state.resume_after);
    if (Number.isFinite(resumeMs) && nowMs >= resumeMs) {
      return store.clearScreenshotSyncState(ownerId);
    }
  }
  return state;
}

export function isOwnerQuotaPaused(ownerId: string, nowMs = Date.now()): boolean {
  const state = getEffectiveQueueState(ownerId, nowMs);
  return state.paused && state.error_category === "daily_quota_exhausted";
}

function buildPausedResult(ownerId: string, state: ScreenshotSyncQueueState): ProcessQueueResult {
  const summary = store.getScreenshotSyncSummaryForOwner(ownerId);
  return {
    ok: false,
    blocked_by_quota: state.error_category === "daily_quota_exhausted",
    paused: true,
    halted_reason: state.paused_message || store.QUOTA_PAUSED_BANNER_MESSAGE,
    error_category: state.error_category,
    resume_after: state.resume_after,
    total_checked: 0,
    migrated: 0,
    skipped: 0,
    failed: 0,
    quota_exceeded: summary.quota_exceeded,
    deferred_backoff: 0,
    summary,
    results: [],
  };
}

/**
 * Core single-flight queue processor for an owner.
 * - Preserves local SQLite image data under all conditions.
 * - Deduplicates identical screenshots via owner-scoped SHA-256 lookup.
 * - Immediately halts on daily_quota_exhausted and persists pause state across restarts.
 * - Applies exponential backoff with jitter only for transient/rate_limited failures.
 */
export async function processOwnerScreenshotQueue(params: {
  ownerId: string;
  fbAuth: { idToken: string; firebaseUid: string };
  force?: boolean;
  probe?: boolean;
  taskIdFilter?: string;
  uploadFn?: typeof uploadScreenshotToFirestore;
}): Promise<ProcessQueueResult> {
  const { ownerId, fbAuth, force = false, probe = false, taskIdFilter } = params;
  const uploadImpl = params.uploadFn ?? uploadScreenshotToFirestore;

  const existingRun = activeOwnerRuns.get(ownerId);
  if (existingRun) {
    return existingRun;
  }

  const runPromise = (async (): Promise<ProcessQueueResult> => {
    const nowMs = Date.now();
    const state = getEffectiveQueueState(ownerId, nowMs);

    // Block futile retry loops during a known hard daily quota exhaustion unless explicitly probing
    if (state.paused && state.error_category === "daily_quota_exhausted" && !probe) {
      return buildPausedResult(ownerId, state);
    }

    let candidates = store.listOwnerScreenshotsForMigration(ownerId, force);
    if (taskIdFilter) {
      candidates = candidates.filter((c) => c.task_id === taskIdFilter);
    }

    // If explicitly probing during/after a quota pause, only test 1 screenshot to avoid wasting writes
    if (probe && candidates.length > 1) {
      candidates = candidates.slice(0, 1);
    }

    let migrated = 0;
    let skipped = 0;
    let failed = 0;
    let quotaExceeded = 0;
    let deferredBackoff = 0;
    let haltedReason: string | null = null;
    let haltedCategory: ScreenshotErrorCategory | null = null;
    let resumeAfter: string | null = null;
    const results: ProcessQueueResult["results"] = [];
    const seenShaInBatch = new Map<string, string>();

    for (const item of candidates) {
      // Re-check SHA-256 checksum integrity before uploading
      const computedSha = store.computeBufferSha256(item.data);
      const effectiveSha = item.sha256 || computedSha;
      if (computedSha !== effectiveSha) {
        store.updateTaskScreenshotCloudState(item.task_id, item.filename, {
          cloudStatus: "failed",
          cloudProvider: "firestore",
          cloudError: "Local screenshot checksum mismatch; refusing corrupted upload.",
          errorCategory: "corrupted",
          lastAttemptAt: store.utcNowIso(),
          sha256: computedSha,
        });
        failed++;
        results.push({
          task_id: item.task_id,
          filename: item.filename,
          status: "failed",
          error_category: "corrupted",
          error: "Local screenshot checksum mismatch.",
        });
        continue;
      }

      // Skip items still in exponential backoff window unless forced/probing
      if (!force && !probe && item.next_retry_at) {
        const nextMs = Date.parse(item.next_retry_at);
        if (Number.isFinite(nextMs) && nowMs < nextMs) {
          deferredBackoff++;
          continue;
        }
      }

      // Cross-task & intra-batch duplicate SHA-256 guard to conserve Firestore free-tier write units
      if (!force) {
        const existingSynced = store.findSyncedScreenshotBySha256(
          ownerId,
          effectiveSha,
          item.task_id,
          item.filename
        );
        const batchDupRef = seenShaInBatch.get(effectiveSha);
        if (existingSynced || batchDupRef) {
          const dupRef = existingSynced
            ? `${existingSynced.task_id}/${existingSynced.filename}`
            : batchDupRef!;
          store.updateTaskScreenshotCloudState(item.task_id, item.filename, {
            cloudStatus: "synced",
            cloudProvider: "firestore",
            cloudScreenshotId: existingSynced?.cloud_screenshot_id ?? null,
            cloudChunkCount: existingSynced?.cloud_chunk_count ?? null,
            cloudUploadedAt: existingSynced?.cloud_uploaded_at ?? store.utcNowIso(),
            cloudError: null,
            errorCategory: null,
            nextRetryAt: null,
            duplicateOf: dupRef,
            verifiedAt: store.utcNowIso(),
            sha256: effectiveSha,
          });
          skipped++;
          results.push({
            task_id: item.task_id,
            filename: item.filename,
            status: "already_synced",
            sha256: effectiveSha,
            chunk_count: existingSynced?.cloud_chunk_count ?? undefined,
          });
          continue;
        }
      }

      const attemptIso = store.utcNowIso();
      store.updateTaskScreenshotCloudState(item.task_id, item.filename, {
        cloudStatus: "uploading",
        cloudProvider: "firestore",
        cloudError: null,
        errorCategory: null,
        nextRetryAt: null,
        lastAttemptAt: attemptIso,
        sha256: effectiveSha,
      });

      let up: FirestoreUploadResult;
      try {
        up = await uploadImpl({
          idToken: fbAuth.idToken,
          firebaseUid: fbAuth.firebaseUid,
          taskId: item.task_id,
          filename: item.filename,
          buffer: item.data,
          mimeType: item.mime_type,
          stepIndex: item.step_index,
          createdAtIso: item.created_at,
          forceReupload: force,
        });
      } catch (err) {
        up = {
          ok: false,
          screenshotId: item.filename,
          chunkCount: 0,
          uploadedChunks: 0,
          sha256: effectiveSha,
          errorKind: "transient",
          errorCategory: "network_transient",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }

      if (up.ok) {
        // Clear any prior quota pause once a real write succeeds
        if (store.getScreenshotSyncState(ownerId).paused) {
          store.clearScreenshotSyncState(ownerId);
        }
        const nowIso = store.utcNowIso();
        store.updateTaskScreenshotCloudState(item.task_id, item.filename, {
          cloudStatus: "synced",
          cloudProvider: "firestore",
          cloudScreenshotId: up.screenshotId,
          cloudChunkCount: up.chunkCount,
          cloudUploadedAt: nowIso,
          cloudError: null,
          errorCategory: null,
          nextRetryAt: null,
          verifiedAt: up.verified !== false ? nowIso : null,
          sha256: up.sha256 || effectiveSha,
        });
        seenShaInBatch.set(effectiveSha, `${item.task_id}/${item.filename}`);
        if (up.skippedDuplicate) {
          skipped++;
        } else {
          migrated++;
        }
        results.push({
          task_id: item.task_id,
          filename: item.filename,
          status: up.skippedDuplicate ? "already_synced" : "synced",
          chunk_count: up.chunkCount,
          sha256: up.sha256 || effectiveSha,
        });
        continue;
      }

      const category: ScreenshotErrorCategory =
        up.errorCategory ||
        (up.errorKind === "quota_exceeded"
          ? "daily_quota_exhausted"
          : up.errorKind === "auth_error"
            ? "auth_error"
            : up.errorKind === "transient"
              ? "network_transient"
              : "unknown");

      const nextRetryCount = (item.retry_count || 0) + 1;
      const errMsg = up.errorMessage || "Cloud Firestore screenshot upload failed.";

      if (category === "daily_quota_exhausted") {
        resumeAfter = up.quotaResetAt || computeNextPacificMidnightIso();
        haltedCategory = "daily_quota_exhausted";
        haltedReason = store.QUOTA_PAUSED_BANNER_MESSAGE;

        store.updateTaskScreenshotCloudState(item.task_id, item.filename, {
          cloudStatus: "quota_exceeded",
          cloudProvider: "firestore",
          cloudScreenshotId: up.screenshotId,
          cloudChunkCount: up.chunkCount || null,
          cloudError: errMsg,
          errorCategory: "daily_quota_exhausted",
          retryCount: nextRetryCount,
          nextRetryAt: resumeAfter,
          lastAttemptAt: attemptIso,
          sha256: up.sha256 || effectiveSha,
        });

        store.setScreenshotSyncState(ownerId, {
          paused: true,
          errorCategory: "daily_quota_exhausted",
          pauseReason: store.QUOTA_PAUSED_BANNER_MESSAGE,
          pausedAt: attemptIso,
          resumeAfter,
          lastError: errMsg,
        });

        quotaExceeded++;
        results.push({
          task_id: item.task_id,
          filename: item.filename,
          status: "quota_exceeded",
          error_category: "daily_quota_exhausted",
          error: errMsg,
        });
        // Immediately stop futile uploads for all remaining queued screenshots!
        break;
      }

      if (category === "rate_limited") {
        const delayMs = computeRetryBackoffMs(nextRetryCount, "rate_limited");
        const nextRetryAt = new Date(Date.now() + delayMs).toISOString();
        haltedCategory = "rate_limited";
        haltedReason = `Firestore rate limit reached temporarily. Retry scheduled after ${new Date(nextRetryAt).toLocaleTimeString()}.`;
        resumeAfter = nextRetryAt;

        store.updateTaskScreenshotCloudState(item.task_id, item.filename, {
          cloudStatus: "quota_exceeded",
          cloudProvider: "firestore",
          cloudScreenshotId: up.screenshotId,
          cloudChunkCount: up.chunkCount || null,
          cloudError: errMsg,
          errorCategory: "rate_limited",
          retryCount: nextRetryCount,
          nextRetryAt,
          lastAttemptAt: attemptIso,
          sha256: up.sha256 || effectiveSha,
        });
        quotaExceeded++;
        results.push({
          task_id: item.task_id,
          filename: item.filename,
          status: "quota_exceeded",
          error_category: "rate_limited",
          error: errMsg,
        });
        break;
      }

      if (category === "auth_error" || category === "permission_denied") {
        haltedCategory = category;
        haltedReason = errMsg;
        store.updateTaskScreenshotCloudState(item.task_id, item.filename, {
          cloudStatus: "failed",
          cloudProvider: "firestore",
          cloudScreenshotId: up.screenshotId,
          cloudChunkCount: up.chunkCount || null,
          cloudError: errMsg,
          errorCategory: category,
          retryCount: nextRetryCount,
          nextRetryAt: null,
          lastAttemptAt: attemptIso,
          sha256: up.sha256 || effectiveSha,
        });
        failed++;
        results.push({
          task_id: item.task_id,
          filename: item.filename,
          status: "failed",
          error_category: category,
          error: errMsg,
        });
        break;
      }

      // Transient network error or other non-quota failure: schedule exponential backoff with jitter
      const nextRetryAt =
        category === "network_transient"
          ? new Date(Date.now() + computeRetryBackoffMs(nextRetryCount, "network_transient")).toISOString()
          : null;
      store.updateTaskScreenshotCloudState(item.task_id, item.filename, {
        cloudStatus: "failed",
        cloudProvider: "firestore",
        cloudScreenshotId: up.screenshotId,
        cloudChunkCount: up.chunkCount || null,
        cloudError: errMsg,
        errorCategory: category,
        retryCount: nextRetryCount,
        nextRetryAt,
        lastAttemptAt: attemptIso,
        sha256: up.sha256 || effectiveSha,
      });
      failed++;
      results.push({
        task_id: item.task_id,
        filename: item.filename,
        status: "failed",
        error_category: category,
        error: errMsg,
      });
    }

    const summary = emitStatus(ownerId, taskIdFilter);
    return {
      ok: failed === 0 && quotaExceeded === 0 && !haltedReason,
      blocked_by_quota: haltedCategory === "daily_quota_exhausted",
      paused: summary.queue_state.paused,
      halted_reason: haltedReason,
      error_category: haltedCategory,
      resume_after: resumeAfter,
      total_checked: candidates.length,
      migrated,
      skipped,
      failed,
      quota_exceeded: quotaExceeded,
      deferred_backoff: deferredBackoff,
      summary,
      results,
    };
  })();

  activeOwnerRuns.set(ownerId, runPromise);
  try {
    return await runPromise;
  } finally {
    if (activeOwnerRuns.get(ownerId) === runPromise) {
      activeOwnerRuns.delete(ownerId);
    }
  }
}

/**
 * Local-first screenshot capture enrollment:
 * 1. Saves image & verified SHA-256 into SQLite (caller also writes local disk cache).
 * 2. Deduplicates against already-synced screenshots owned by the same user.
 * 3. Returns immediately without blocking the agent loop.
 * 4. Schedules non-blocking cloud sync only when not paused by daily quota.
 */
export function enqueueLocalScreenshotForSync(params: {
  ownerId: string;
  taskId: string;
  filename: string;
  buffer: Buffer;
  mimeType: string;
  stepIndex: number;
  createdAtIso: string;
  fbAuth?: { idToken: string; firebaseUid: string } | null;
}): {
  sha256: string;
  cloudStatus: ScreenshotCloudStatus;
  cloudChunkCount: number | null;
  cloudError: string | null;
  queued: boolean;
} {
  const sha256 = store.computeBufferSha256(params.buffer);
  const existingSynced = store.findSyncedScreenshotBySha256(
    params.ownerId,
    sha256,
    params.taskId,
    params.filename
  );

  // Preserve locally FIRST regardless of Firestore availability or quota status
  if (existingSynced) {
    store.saveTaskScreenshot(params.taskId, params.filename, params.buffer, params.mimeType, {
      stepIndex: params.stepIndex,
      sha256,
      cloudStatus: "synced",
      cloudProvider: "firestore",
      cloudScreenshotId: existingSynced.cloud_screenshot_id,
      cloudChunkCount: existingSynced.cloud_chunk_count,
      cloudUploadedAt: existingSynced.cloud_uploaded_at,
      cloudError: null,
      createdAt: params.createdAtIso,
    });
    store.updateTaskScreenshotCloudState(params.taskId, params.filename, {
      cloudStatus: "synced",
      cloudProvider: "firestore",
      cloudScreenshotId: existingSynced.cloud_screenshot_id,
      cloudChunkCount: existingSynced.cloud_chunk_count,
      cloudUploadedAt: existingSynced.cloud_uploaded_at,
      cloudError: null,
      duplicateOf: `${existingSynced.task_id}/${existingSynced.filename}`,
      verifiedAt: store.utcNowIso(),
      sha256,
    });
    emitStatus(params.ownerId, params.taskId);
    return {
      sha256,
      cloudStatus: "synced",
      cloudChunkCount: existingSynced.cloud_chunk_count,
      cloudError: null,
      queued: false,
    };
  }

  const fbAuth = params.fbAuth !== undefined ? params.fbAuth : getValidUserFirebaseToken(params.ownerId);
  const qState = getEffectiveQueueState(params.ownerId);
  const isDailyQuotaPaused = qState.paused && qState.error_category === "daily_quota_exhausted";

  const initialStatus: ScreenshotCloudStatus = !fbAuth
    ? "local_only"
    : isDailyQuotaPaused
      ? "quota_exceeded"
      : "pending";
  const initialError = !fbAuth
    ? "Locally saved. Sign in with Google for Cloud Firestore backup."
    : isDailyQuotaPaused
      ? store.QUOTA_PAUSED_BANNER_MESSAGE
      : null;

  store.saveTaskScreenshot(params.taskId, params.filename, params.buffer, params.mimeType, {
    stepIndex: params.stepIndex,
    sha256,
    cloudStatus: initialStatus,
    cloudProvider: fbAuth ? "firestore" : null,
    cloudError: initialError,
    createdAt: params.createdAtIso,
  });

  if (isDailyQuotaPaused) {
    store.updateTaskScreenshotCloudState(params.taskId, params.filename, {
      cloudStatus: "quota_exceeded",
      cloudProvider: "firestore",
      cloudError: store.QUOTA_PAUSED_BANNER_MESSAGE,
      errorCategory: "daily_quota_exhausted",
      nextRetryAt: qState.resume_after,
      sha256,
    });
  }

  emitStatus(params.ownerId, params.taskId);

  // Trigger non-blocking background sync ONLY when authenticated and NOT quota-paused
  if (fbAuth && !isDailyQuotaPaused) {
    queueMicrotask(() => {
      void processOwnerScreenshotQueue({
        ownerId: params.ownerId,
        fbAuth,
        taskIdFilter: params.taskId,
      }).catch(() => {
        // Never surface unhandled rejection into agent execution
      });
    });
  }

  return {
    sha256,
    cloudStatus: initialStatus,
    cloudChunkCount: null,
    cloudError: initialError,
    queued: Boolean(fbAuth && !isDailyQuotaPaused),
  };
}

/**
 * Lightweight periodic background resume:
 * - Zero Firestore calls when queue is empty, user is unauthenticated, or daily quota is paused.
 * - Automatically resumes once backoff expires or quota reset window passes.
 */
export function startScreenshotSyncScheduler(intervalMs = 60_000): void {
  const recovered = store.resetStuckUploadingScreenshots();
  if (recovered > 0) {
    console.log(`[screenshot-sync] Recovered ${recovered} interrupted uploading screenshot(s) back to pending.`);
  }
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    const owners = store.listOwnersWithPendingScreenshots();
    for (const ownerId of owners) {
      if (isOwnerQuotaPaused(ownerId)) continue;
      const fbAuth = getValidUserFirebaseToken(ownerId);
      if (!fbAuth) continue;
      void processOwnerScreenshotQueue({ ownerId, fbAuth }).catch(() => {
        // Non-fatal background sync error
      });
    }
  }, intervalMs);
  if (typeof schedulerTimer.unref === "function") {
    schedulerTimer.unref();
  }
}

export function stopScreenshotSyncScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
