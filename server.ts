import "dotenv/config";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import * as store from "./server/store.ts";
import {
  AuthError,
  authenticateVerifiedFirebaseUser,
  changeUserPassword,
  confirmEmailVerification,
  extractBearerToken,
  loginUser,
  logoutToken,
  registerUser,
  requestEmailVerification,
  requestPasswordReset,
  requireAuth,
  resetPasswordWithCode,
  resolveUserFromToken,
  updateProfile,
  type AuthenticatedRequest,
} from "./server/auth.ts";
import { verifyFirebaseIdToken } from "./server/firebaseAuth.ts";
import {
  clearUserFirebaseToken,
  FirebaseContextError,
  getValidUserFirebaseToken,
  rememberUserFirebaseToken,
  resolveFirebaseAuthForRequest,
} from "./server/firebaseContext.ts";
import {
  deleteTaskScreenshotsFromFirestore,
  downloadScreenshotFromFirestore,
  listTaskScreenshotsInFirestore,
} from "./server/firestoreScreenshots.ts";
import {
  getEffectiveQueueState,
  processOwnerScreenshotQueue,
  setScreenshotSyncStatusListener,
  startScreenshotSyncScheduler,
  stopScreenshotSyncScheduler,
} from "./server/screenshotSyncQueue.ts";
import {
  type AgentControlSignal,
  getConfiguredModel,
  runAutonomousAgentTask,
} from "./server/agent.ts";
import {
  getEnvModelDiagnostics,
  getTaskTimeoutDiagnostics,
  resolveEffectiveTaskTimeoutMs,
} from "./server/modelConfig.ts";
import {
  BrowserLockError,
  captureLivePreviewBuffer,
  closeAllManagedBrowsersOnShutdown,
  closeBrowserSession,
  connectExternalEdgeCdp,
  executeManualAction,
  findTaskTabBindingForOwner,
  focusTaskTab,
  getActivePageForSession,
  getBrowserSession,
  getPersistentSessionForOwner,
  listBrowserSessionsForOwner,
  observePage,
  reconnectPersistentBrowser,
  releaseBrowserSession,
  setKeepBrowserOpen,
  setSessionStatus,
  switchTab,
  switchTabByPageId,
  waitForPageSettle,
} from "./server/browserController.ts";
import { verifyVideoPlayback } from "./server/playbackDiagnostics.ts";
import {
  createSystemBrowserOAuthRequest,
  exchangeGoogleOAuthCode,
  getGoogleOAuthStatus,
  hashSessionBinding,
  openUrlInSystemBrowser,
  redactGoogleSecrets,
  refreshGoogleAccessToken,
  revokeGoogleOAuth,
  verifyGoogleOAuthConnection,
} from "./server/googleOAuth.ts";
import {
  GoogleApiError,
  calendarListEvents,
  docsReadDocument,
  driveReadSupportedFile,
  driveSearchFiles,
  gmailReadMessage,
  gmailSearchMessages,
  sheetsGetSpreadsheetMetadata,
  sheetsReadValues,
} from "./server/googleApiClients.ts";
import {
  captureThirdPartyAuthSnapshot,
  verifyThirdPartyAuthTransition,
} from "./server/thirdPartyAuthVerifier.ts";
import {
  isBrowserDiagnosticRunning,
  runBrowserDiagnostic,
} from "./server/browserDiagnostic.ts";
import {
  detectEdgeInstallation,
  getBrowserDiagnosticsReport,
  inspectEdgeProfiles,
  normalizeTaskBrowserType,
  probeEdgeCdpEndpoint,
  resolveBrowserRoute,
} from "./server/browserExecutionRouter.ts";
import { generateAndStoreReports, regenerateReportBuffer } from "./server/reports.ts";
import { isValidReportFormat } from "./server/dataStructuring.ts";
import { getMimeTypeForFormat } from "./server/documentGenerator.ts";
import type { ReportFormat } from "./server/types.ts";
import {
  classifyAccessStrategy,
  detectAccessRestriction,
  getAccessCapabilities,
} from "./server/accessLayer.ts";
import {
  deleteStagedFileIfPresent,
  detectFileCategory,
  downloadUrlToStaging,
  normalizeDuplicatePolicy,
  resolveStagedFilePath,
  sanitizeDestinationFolder,
  sanitizeFilename,
} from "./server/downloads.ts";
import {
  MAX_AUDIO_BYTES,
  deleteRetainedAudioIfPresent,
  getVoiceEngineStatus,
  interpretVoiceIntent,
  transcribeAndVerifyAudio,
} from "./server/voice.ts";
import { BUILTIN_VOICE_VOCABULARY } from "./server/voiceDictionary.ts";
import { validateNavigationUrl } from "./server/urlSafety.ts";
import { detectRuntimeObstacle, evaluateGoalCompletion } from "./server/completionVerifier.ts";
import { getRuntimeConfig } from "./server/runtimeConfig.ts";
import { probeLocalComputerAgent } from "./server/localComputerAgent.ts";
import {
  TERMINAL_TASK_STATUSES,
  type AdditionalInstructionItem,
  type ApprovalDecisionPayload,
  type ApprovalRecord,
  type DiscoveryDecisionAction,
  type IntegrationConfig,
  type InterventionAction,
  type TaskAttemptRecord,
  type TaskBrowserType,
  type TaskDetail,
  type VerificationRecord,
} from "./server/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = path.resolve(__dirname, "demo");
const DIST_DIR = path.resolve(__dirname, "dist");
const RUNTIME_CONFIG = getRuntimeConfig();
const PORT = RUNTIME_CONFIG.port;
const HOST = RUNTIME_CONFIG.host;

fs.mkdirSync(DEMO_DIR, { recursive: true });
fs.mkdirSync(store.SCREENSHOTS_DIR, { recursive: true });
fs.mkdirSync(store.REPORTS_DIR, { recursive: true });

interface PendingApprovalEntry {
  approval: ApprovalRecord;
  resolve: (payload: ApprovalDecisionPayload) => void;
}

interface TaskRuntime {
  ownerId: string;
  control: AgentControlSignal;
  pendingApproval: PendingApprovalEntry | null;
  wsClients: Set<WebSocket>;
}

const taskRuntimes = new Map<string, TaskRuntime>();

function createEmptyControl(): AgentControlSignal {
  return {
    cancelled: false,
    paused: false,
    manualTakeover: false,
    awaitingDecision: false,
    resumeWaiters: [],
    pendingDecisionResolver: null,
    pendingInterventionResolver: null,
    additionalInstructions: [],
  };
}

function ensureRuntime(taskId: string, ownerId?: string): TaskRuntime {
  let rt = taskRuntimes.get(taskId);
  if (!rt) {
    const task = store.getTask(taskId);
    rt = {
      ownerId: ownerId || task?.owner_id || "",
      control: createEmptyControl(),
      pendingApproval: null,
      wsClients: new Set(),
    };
    taskRuntimes.set(taskId, rt);
  } else if (ownerId && !rt.ownerId) {
    rt.ownerId = ownerId;
  }
  return rt;
}

function wakeResumeWaiters(control: AgentControlSignal): void {
  const waiters = control.resumeWaiters.splice(0, control.resumeWaiters.length);
  for (const fn of waiters) {
    try {
      fn();
    } catch {
      // Ignore waiter errors
    }
  }
}

function broadcast(taskId: string, event: Record<string, unknown>): void {
  const rt = taskRuntimes.get(taskId);
  if (!rt) return;
  const message = JSON.stringify(event);
  for (const ws of Array.from(rt.wsClients)) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    } else {
      rt.wsClients.delete(ws);
    }
  }
}

function waitForApproval(
  taskId: string,
  approval: ApprovalRecord
): Promise<ApprovalDecisionPayload> {
  const rt = ensureRuntime(taskId, approval.owner_id);
  return new Promise((resolve) => {
    rt.pendingApproval = { approval, resolve };
  });
}

function resolvePendingApproval(
  taskId: string,
  payload: ApprovalDecisionPayload
): boolean {
  const rt = taskRuntimes.get(taskId);
  if (!rt || !rt.pendingApproval) return false;
  const entry = rt.pendingApproval;
  rt.pendingApproval = null;
  entry.resolve(payload);
  return true;
}

function buildTaskDetail(taskId: string): TaskDetail | null {
  const task = store.getTask(taskId);
  if (!task) return null;
  const shotMetaList = store.listTaskScreenshotsForTask(task.id);
  const shotByFilename = new Map(shotMetaList.map((s) => [s.filename, s]));
  const enrichedSteps = store.listSteps(task.id).map((step) => {
    if (!step.screenshot_path) return step;
    const filename = path.basename(step.screenshot_path.split("?")[0]);
    const meta = shotByFilename.get(filename);
    if (!meta) return step;
    return {
      ...step,
      screenshot_cloud_status: meta.cloud_status,
      screenshot_chunk_count: meta.cloud_chunk_count,
      screenshot_cloud_error: meta.cloud_error,
    };
  });
  return {
    ...task,
    steps: enrichedSteps,
    approvals: store.listApprovalsForTask(task.id),
    reports: store.listReportsForTask(task.id),
  };
}

function getOriginUrl(req: express.Request): string {
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto =
    typeof protoHeader === "string"
      ? protoHeader.split(",")[0].trim()
      : req.protocol || "http";
  const host = req.get("host") || `localhost:${PORT}`;
  return `${proto === "https" ? "https" : "http"}://${host}`;
}

function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return (
    resolvedTarget === resolvedBase ||
    resolvedTarget.startsWith(resolvedBase + path.sep)
  );
}

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

function getOwnedTask(
  taskId: string | string[] | undefined,
  ownerId: string,
  res: express.Response
) {
  const id = paramStr(taskId);
  const task = store.getTask(id);
  if (!task) {
    res.status(404).json({ detail: "Task not found." });
    return null;
  }
  if (task.owner_id !== ownerId) {
    res.status(403).json({ detail: "Access denied." });
    return null;
  }
  return task;
}

async function findLiveSessionForTask(ownerId: string, task: { id: string; session_id: string | null }) {
  if (task.session_id) {
    const direct = getBrowserSession(task.session_id);
    if (
      direct &&
      direct.ownerId === ownerId &&
      (!direct.persistent || direct.activeTaskId === task.id || direct.taskId === task.id)
    ) {
      return direct;
    }
  }
  const ownerSessions = await listBrowserSessionsForOwner(ownerId);
  const match = ownerSessions.find(
    (s) => s.task_id === task.id || s.locked_by_task_id === task.id
  );
  if (match) {
    const live = getBrowserSession(match.id);
    if (live) {
      store.updateTask(task.id, { session_id: live.id });
      return live;
    }
  }
  return null;
}

function escapeHtmlText(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SECURITY_BLOCKING_INTERVENTION_KINDS = new Set([
  "captcha",
  "mfa_otp",
  "login_required",
  "google_oauth_handoff",
  "third_party_google_sso",
  "payment_confirmation",
  "permission_request",
  "bot_protection",
]);

function getPauseSecurityBlockReason(task: { id: string; pending_intervention?: { obstacle_kind?: string; title?: string; explanation?: string } | null; manual_takeover?: boolean; status?: string }): string | null {
  if (task.pending_intervention && SECURITY_BLOCKING_INTERVENTION_KINDS.has(String(task.pending_intervention.obstacle_kind || ""))) {
    return task.pending_intervention.explanation || task.pending_intervention.title || "Security or human verification is still required.";
  }
  const approvals = store.listApprovalsForTask(task.id);
  const pendingApproval = approvals.find((a) => a.status === "pending");
  if (pendingApproval) {
    return `Waiting for explicit approval/verification: ${pendingApproval.description}`;
  }
  if (task.manual_takeover && task.status === "paused") {
    return "Manual browser takeover is active. Complete your verification or sign-in in the browser, then click Return Control.";
  }
  return null;
}

function launchTaskRun(params: {
  ownerId: string;
  instruction: string;
  explicitTargetUrl?: string | null;
  originUrl: string;
  parentTaskId?: string | null;
  attemptNumber?: number;
  attemptHistory?: TaskAttemptRecord[];
  additionalInstructions?: AdditionalInstructionItem[];
  reuseTaskTab?: boolean;
  preferredPageId?: string | null;
  allowConcurrentTabs?: boolean;
  initialRecords?: Array<Record<string, unknown>>;
  priorContextNote?: string | null;
  browserType?: TaskBrowserType;
  browserProfileId?: string | null;
  useDedicatedEdgeFallback?: boolean;
}) {
  const settings = store.getUserSettings(params.ownerId);
  const taskId = crypto.randomUUID();
  const modelName = getConfiguredModel(settings);
  const effectiveTimeoutMs = resolveEffectiveTaskTimeoutMs(settings);
  const runtimeCfg = getRuntimeConfig();
  const selectedBrowserType = normalizeTaskBrowserType(params.browserType);
  const task = store.createTask({
    id: taskId,
    ownerId: params.ownerId,
    instruction: params.instruction,
    targetUrl: params.explicitTargetUrl ?? null,
    maxSteps: settings.max_steps,
    taskTimeoutMs: effectiveTimeoutMs,
    modelName,
    parentTaskId: params.parentTaskId ?? null,
    attemptNumber: params.attemptNumber ?? 1,
    attemptHistory: params.attemptHistory ?? [],
    additionalInstructions: params.additionalInstructions ?? [],
    browserType: selectedBrowserType,
    browserProfileId: params.browserProfileId ?? null,
    executionMode: runtimeCfg.executionMode,
    browserConnectionStatus: "pending",
    browserUseDedicatedFallback: Boolean(params.useDedicatedEdgeFallback),
  });

  const rt = ensureRuntime(taskId, params.ownerId);
  rt.control = createEmptyControl();
  if (Array.isArray(params.additionalInstructions) && params.additionalInstructions.length > 0) {
    rt.control.additionalInstructions = [...params.additionalInstructions];
  }
  rt.control.onInstructionStatusChange = (itemId) => {
    const updatedTask = store.getTask(taskId);
    const list = updatedTask?.additional_instructions || [];
    const item = list.find((a) => a.id === itemId);
    if (item && updatedTask) {
      broadcast(taskId, {
        type: "additional_instruction",
        item,
        additional_instructions: list,
        task: updatedTask,
      });
    }
  };
  rt.pendingApproval = null;

  void runAutonomousAgentTask({
    taskId,
    ownerId: params.ownerId,
    instruction: task.instruction,
    explicitTargetUrl: params.explicitTargetUrl ?? null,
    settings,
    originUrl: params.originUrl,
    control: rt.control,
    waitForApproval: (approval) => waitForApproval(taskId, approval),
    emit: (event) => broadcast(taskId, event),
    reuseTaskTab: params.reuseTaskTab,
    preferredPageId: params.preferredPageId,
    allowConcurrentTabs: params.allowConcurrentTabs ?? true,
    attemptNumber: params.attemptNumber ?? 1,
    initialRecords: params.initialRecords ?? [],
    priorContextNote: params.priorContextNote ?? null,
    browserType: selectedBrowserType,
    browserProfileId: params.browserProfileId ?? null,
    useDedicatedEdgeFallback: Boolean(params.useDedicatedEdgeFallback),
  })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[task:${taskId}] Unhandled execution error:`, err);
      try {
        const current = store.getTask(taskId);
        if (current && !TERMINAL_TASK_STATUSES.has(current.status)) {
          const updated = store.updateTask(
            taskId,
            {
              status: "failed",
              error_stage: "agent_runtime",
              error_message: msg,
              session_id: null,
              manual_takeover: false,
              pending_decision: null,
              completed_at: store.utcNowIso(),
            },
            true
          );
          broadcast(taskId, { type: "task_failed", error: msg, task: updated });
        }
      } catch {
        // Ignore secondary failure while reporting fatal task error
      }
    })
    .finally(() => {
      const runtime = taskRuntimes.get(taskId);
      if (runtime) {
        runtime.pendingApproval = null;
        runtime.control.pendingDecisionResolver = null;
        runtime.control.pendingInterventionResolver = null;
      }
    });

  return task;
}

function sendReplayState(ws: WebSocket, taskId: string): void {
  const task = store.getTask(taskId);
  if (!task || ws.readyState !== WebSocket.OPEN) return;

  ws.send(JSON.stringify({ type: "task_status", task }));
  try {
    ws.send(
      JSON.stringify({
        type: "screenshot_sync_status",
        task_id: taskId,
        summary: store.getScreenshotSyncSummaryForOwner(task.owner_id),
      })
    );
  } catch {
    // Non-fatal replay enrichment error
  }

  for (const step of store.listSteps(taskId)) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "step_update", step }));
    }
  }

  const approvals = store.listApprovalsForTask(taskId);
  const pendingApproval = approvals.find((a) => a.status === "pending");
  if (task.status === "needs_user_action" && task.pending_intervention) {
    ws.send(
      JSON.stringify({
        type: "intervention_required",
        intervention: task.pending_intervention,
        intervention_history: task.intervention_history || [],
        task,
      })
    );
  } else if (task.status === "waiting_for_approval" && pendingApproval) {
    ws.send(
      JSON.stringify({
        type: "approval_created",
        approval: pendingApproval,
        step:
          store.listSteps(taskId).find((s) => s.step_index === pendingApproval.step_index) ??
          null,
      })
    );
  } else if (
    task.status === "completed" ||
    task.status === "partial" ||
    task.status === "blocked"
  ) {
    ws.send(
      JSON.stringify({
        type: "task_complete",
        status: task.status,
        report: task.report_json,
        reports: store.listReportsForTask(taskId),
        task,
      })
    );
  } else if (task.status === "failed") {
    ws.send(
      JSON.stringify({
        type: "task_failed",
        error: task.error_message || "Task failed. Check timeline for details.",
        reports: store.listReportsForTask(taskId),
        task,
      })
    );
  } else if (task.status === "cancelled") {
    ws.send(
      JSON.stringify({
        type: "task_cancelled",
        reports: store.listReportsForTask(taskId),
        task,
      })
    );
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  // Recover any interrupted screenshot uploads and broadcast live queue updates to WS clients
  startScreenshotSyncScheduler();
  setScreenshotSyncStatusListener(({ ownerId, taskId, summary }) => {
    for (const [rtTaskId, rt] of taskRuntimes.entries()) {
      if (rt.ownerId === ownerId && (!taskId || rtTaskId === taskId) && rt.wsClients.size > 0) {
        broadcast(rtTaskId, {
          type: "screenshot_sync_status",
          task_id: rtTaskId,
          summary,
        });
      }
    }
  });

  // Public demo CRM surface (preserved for testing real Playwright form/table automation)
  app.use("/demo", express.static(DEMO_DIR));

  // Health probe
  app.get("/api/health", (_req, res) => {
    const cfg = getRuntimeConfig();
    res.json({
      status: "ok",
      storage: store.getStorageMeta().backend,
      execution_mode: cfg.executionMode,
      browser_runtime: cfg.browserRuntime,
    });
  });

  // Authenticated dual-mode runtime & local Windows agent status (never exposes secrets)
  app.get("/api/runtime/status", requireAuth, async (_req: AuthenticatedRequest, res) => {
    const cfg = getRuntimeConfig();
    const localAgent = await probeLocalComputerAgent();
    res.json({
      execution_mode: cfg.executionMode,
      browser_runtime: cfg.browserRuntime,
      browser_headless: cfg.browserHeadless,
      browser_executable_configured: Boolean(cfg.browserExecutablePath),
      persistent_browser: cfg.persistentBrowser,
      browser_cdp_enabled: cfg.browserCdpEnabled,
      download_bridge_port: cfg.downloadBridgePort,
      platform: cfg.platform,
      node_version: cfg.nodeVersion,
      host: cfg.host,
      port: cfg.port,
      local_computer_agent: localAgent,
    });
  });

  // Protected isolated Chromium + Playwright diagnostic endpoint (PRESERVED EXACTLY)
  app.post("/api/diagnostics/browser", async (req, res) => {
    const configuredToken = (process.env.BROWSER_TEST_TOKEN || "").trim();
    if (!configuredToken) {
      res.status(503).json({
        success: false,
        browserLaunched: false,
        browserVersion: null,
        navigationSuccessful: false,
        pageTitle: null,
        domReadSuccessful: false,
        clickSuccessful: false,
        screenshotSuccessful: false,
        screenshotBase64: null,
        elapsedMilliseconds: 0,
        errorStage: "auth_config",
        errorMessage: "BROWSER_TEST_TOKEN is not configured on the server.",
      });
      return;
    }

    const rawHeader = req.headers["x-browser-test-token"];
    const providedToken = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader || "").trim();
    const expectedDigest = crypto.createHash("sha256").update(configuredToken).digest();
    const providedDigest = crypto.createHash("sha256").update(providedToken).digest();
    if (!providedToken || !crypto.timingSafeEqual(expectedDigest, providedDigest)) {
      res.status(401).json({
        success: false,
        browserLaunched: false,
        browserVersion: null,
        navigationSuccessful: false,
        pageTitle: null,
        domReadSuccessful: false,
        clickSuccessful: false,
        screenshotSuccessful: false,
        screenshotBase64: null,
        elapsedMilliseconds: 0,
        errorStage: "auth",
        errorMessage: "Invalid or missing x-browser-test-token header.",
      });
      return;
    }

    if (isBrowserDiagnosticRunning()) {
      res.status(409).json({
        success: false,
        browserLaunched: false,
        browserVersion: null,
        navigationSuccessful: false,
        pageTitle: null,
        domReadSuccessful: false,
        clickSuccessful: false,
        screenshotSuccessful: false,
        screenshotBase64: null,
        elapsedMilliseconds: 0,
        errorStage: "concurrency",
        errorMessage: "A browser diagnostic test is already running.",
      });
      return;
    }

    const result = await runBrowserDiagnostic();
    res.status(result.success ? 200 : 500).json(result);
  });

  // Live CRM records endpoints for /demo/crm.html
  app.get("/api/demo/records", (_req, res) => {
    res.json(store.getCrmRecords());
  });

  app.post("/api/demo/records", (req, res) => {
    const name = String(req.body?.name ?? req.body?.Name ?? "").trim();
    const email = String(req.body?.email ?? req.body?.Email ?? "").trim();
    const enquiry = String(req.body?.enquiry ?? req.body?.Enquiry ?? "").trim();
    if (!name || !email || !enquiry) {
      res.status(400).json({ detail: "Name, Email, and Enquiry are required." });
      return;
    }
    const created = store.addCrmRecord({ Name: name, Email: email, Enquiry: enquiry });
    res.status(201).json(created);
  });

  // ---- Auth Routes ----
  app.post("/api/auth/register", (req, res) => {
    try {
      const email = String(req.body?.email ?? "");
      const password = String(req.body?.password ?? "");
      const displayName =
        typeof req.body?.displayName === "string"
          ? req.body.displayName
          : typeof req.body?.display_name === "string"
            ? req.body.display_name
            : undefined;
      const result = registerUser({ email, password, displayName });
      res.status(201).json(result);
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 400;
      res.status(status).json({
        detail: err instanceof Error ? err.message : "Registration failed.",
      });
    }
  });

  app.post("/api/auth/login", (req, res) => {
    try {
      const email = String(req.body?.email ?? "");
      const password = String(req.body?.password ?? "");
      const result = loginUser({ email, password });
      res.json(result);
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 401;
      res.status(status).json({
        detail: err instanceof Error ? err.message : "Invalid credentials.",
      });
    }
  });

  app.post("/api/auth/logout", requireAuth, (req: AuthenticatedRequest, res) => {
    clearUserFirebaseToken(req.user!.id);
    logoutToken(req.rawToken);
    res.json({ ok: true });
  });

  app.get("/api/auth/me", requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({
      user: req.user,
      storage: store.getStorageMeta(),
    });
  });

  app.post("/api/auth/forgot-password", (req, res) => {
    try {
      const email = String(req.body?.email ?? "");
      const result = requestPasswordReset(email);
      res.json(result);
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 400;
      res.status(status).json({
        detail: err instanceof Error ? err.message : "Failed to initiate password reset.",
      });
    }
  });

  app.post("/api/auth/reset-password", (req, res) => {
    try {
      const email = String(req.body?.email ?? "");
      const codeOrToken = String(
        req.body?.code ||
          req.body?.token ||
          req.body?.resetCode ||
          req.body?.codeOrToken ||
          ""
      );
      const newPassword = String(req.body?.newPassword || req.body?.password || "");
      const result = resetPasswordWithCode({ email, codeOrToken, newPassword });
      res.json(result);
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 400;
      res.status(status).json({
        detail: err instanceof Error ? err.message : "Failed to reset password.",
      });
    }
  });

  app.post("/api/auth/verify-email/request", requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const result = requestEmailVerification(req.user!.id);
      res.json(result);
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 400;
      res.status(status).json({
        detail: err instanceof Error ? err.message : "Failed to request email verification.",
      });
    }
  });

  app.post("/api/auth/verify-email/confirm", requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const codeOrToken = String(
        req.body?.code ||
          req.body?.token ||
          req.body?.verificationCode ||
          req.body?.codeOrToken ||
          ""
      );
      const result = confirmEmailVerification(req.user!.id, codeOrToken);
      res.json(result);
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 400;
      res.status(status).json({
        detail: err instanceof Error ? err.message : "Failed to confirm email verification.",
      });
    }
  });

  app.put("/api/auth/profile", requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const displayName = String(req.body?.displayName || req.body?.display_name || "");
      const result = updateProfile(req.user!.id, displayName);
      res.json(result);
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 400;
      res.status(status).json({
        detail: err instanceof Error ? err.message : "Failed to update profile.",
      });
    }
  });

  app.post("/api/auth/change-password", requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const currentPassword = String(req.body?.currentPassword || req.body?.current_password || "");
      const newPassword = String(req.body?.newPassword || req.body?.new_password || "");
      const result = changeUserPassword(req.user!.id, currentPassword, newPassword);
      res.json(result);
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 400;
      res.status(status).json({
        detail: err instanceof Error ? err.message : "Failed to change password.",
      });
    }
  });

  app.post("/api/auth/firebase-sync", async (req, res) => {
    try {
      const bearer = extractBearerToken(req);
      const bodyToken =
        typeof req.body?.idToken === "string" ? req.body.idToken.trim() : "";
      const idToken = bearer || bodyToken;
      if (!idToken) {
        res.status(401).json({ detail: "Missing Firebase ID token." });
        return;
      }
      const verified = await verifyFirebaseIdToken(idToken);
      const result = authenticateVerifiedFirebaseUser(verified);
      rememberUserFirebaseToken(result.user.id, verified.uid, verified.email, idToken);
      res.json(result);
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 401;
      res.status(status).json({
        detail:
          err instanceof Error
            ? err.message
            : "Firebase authentication verification failed.",
      });
    }
  });

  // ---- Per-Account Cloud Sync Export / Import (strictly owner-scoped) ----
  app.get("/api/sync/export", requireAuth, (req: AuthenticatedRequest, res) => {
    const ownerId = req.user!.id;
    const settings = store.getUserSettings(ownerId);
    const tasks = store.listTasksForOwner(ownerId).slice(0, 100);
    const stepsByTask: Record<string, ReturnType<typeof store.listSteps>> = {};
    for (const t of tasks) {
      stepsByTask[t.id] = store.listSteps(t.id).slice(0, 200);
    }
    const rawReports = store.listReportsForOwner(ownerId).slice(0, 200);
    const reports = rawReports.map((r) => {
      let records: Array<Record<string, unknown>> = [];
      if (r.report_data_json) {
        try {
          const parsed = JSON.parse(r.report_data_json);
          if (Array.isArray(parsed)) {
            records = parsed.slice(0, 300);
          } else if (parsed && Array.isArray(parsed.records)) {
            records = parsed.records.slice(0, 300);
          }
        } catch {
          records = [];
        }
      }
      return {
        id: r.id,
        task_id: r.task_id,
        owner_id: ownerId,
        format: r.format,
        filename: r.filename,
        source_url: r.source_url,
        record_count: r.record_count,
        size_bytes: r.size_bytes,
        created_at: r.created_at,
        download_count: r.download_count,
        last_downloaded_at: r.last_downloaded_at,
        records,
      };
    });
    const approvals = store.listApprovalsForOwner(ownerId).slice(0, 100);
    const integrations = store.listIntegrationsForOwner(ownerId).slice(0, 50);

    res.json({
      owner_id: ownerId,
      settings,
      tasks,
      stepsByTask,
      reports,
      approvals,
      integrations,
    });
  });

  app.post(
    "/api/sync/import",
    express.json({ limit: "8mb" }),
    requireAuth,
    (req: AuthenticatedRequest, res) => {
      const ownerId = req.user!.id;
      const body = (req.body || {}) as Record<string, unknown>;
      const counts = {
        settings: false,
        tasks: 0,
        steps: 0,
        reports: 0,
        approvals: 0,
        integrations: 0,
      };

      // Settings: only update if incoming updated_at is strictly newer or local is default/missing
      if (body.settings && typeof body.settings === "object") {
        const s = body.settings as Record<string, unknown>;
        try {
          const local = store.getUserSettings(ownerId);
          const incomingUpdated =
            typeof s.updated_at === "string" ? Date.parse(s.updated_at) : 0;
          const localUpdated = Date.parse(local.updated_at || "1970-01-01T00:00:00.000Z");
          if (incomingUpdated >= localUpdated) {
            store.updateUserSettings(ownerId, {
              model_name: typeof s.model_name === "string" ? s.model_name : undefined,
              max_steps: typeof s.max_steps === "number" ? s.max_steps : undefined,
              step_timeout_ms:
                typeof s.step_timeout_ms === "number" ? s.step_timeout_ms : undefined,
              task_timeout_ms:
                typeof s.task_timeout_ms === "number" ? s.task_timeout_ms : undefined,
              max_concurrent_sessions:
                typeof s.max_concurrent_sessions === "number"
                  ? s.max_concurrent_sessions
                  : undefined,
              capture_screenshots:
                typeof s.capture_screenshots === "boolean"
                  ? s.capture_screenshots
                  : undefined,
              block_private_networks:
                typeof s.block_private_networks === "boolean"
                  ? s.block_private_networks
                  : undefined,
              require_approval_for_writes:
                typeof s.require_approval_for_writes === "boolean"
                  ? s.require_approval_for_writes
                  : undefined,
              retention_days:
                typeof s.retention_days === "number" ? s.retention_days : undefined,
            });
            counts.settings = true;
          }
        } catch {
          // Non-fatal invalid settings patch
        }
      }

      // Tasks first (foreign key parent for steps/reports/approvals)
      if (Array.isArray(body.tasks)) {
        for (const rawTask of body.tasks) {
          if (!rawTask || typeof rawTask !== "object") continue;
          const t = rawTask as Record<string, unknown>;
          if (typeof t.id !== "string" || typeof t.instruction !== "string") continue;
          const result = store.importTaskIfMissingOrNewer(ownerId, {
            id: t.id,
            short_title: typeof t.short_title === "string" ? t.short_title : null,
            instruction: t.instruction,
            additional_instructions: Array.isArray(t.additional_instructions)
              ? (t.additional_instructions as any)
              : [],
            target_url: typeof t.target_url === "string" ? t.target_url : null,
            objective: typeof t.objective === "string" ? t.objective : null,
            status: typeof t.status === "string" ? (t.status as any) : "completed",
            plan: Array.isArray(t.plan) ? (t.plan as any) : [],
            current_step_index:
              typeof t.current_step_index === "number" ? t.current_step_index : 0,
            current_url: typeof t.current_url === "string" ? t.current_url : null,
            max_steps: typeof t.max_steps === "number" ? t.max_steps : 15,
            manual_takeover: Boolean(t.manual_takeover),
            created_at:
              typeof t.created_at === "string" ? t.created_at : store.utcNowIso(),
            started_at: typeof t.started_at === "string" ? t.started_at : null,
            completed_at: typeof t.completed_at === "string" ? t.completed_at : null,
            elapsed_ms: typeof t.elapsed_ms === "number" ? t.elapsed_ms : null,
            task_timeout_ms:
              typeof t.task_timeout_ms === "number" ? t.task_timeout_ms : undefined,
            approval_wait_ms:
              typeof t.approval_wait_ms === "number" ? t.approval_wait_ms : 0,
            model_name: typeof t.model_name === "string" ? t.model_name : null,
            extracted_records: Array.isArray(t.extracted_records)
              ? (t.extracted_records as Array<Record<string, unknown>>)
              : [],
            report_json: typeof t.report_json === "string" ? t.report_json : null,
            report_ids: Array.isArray(t.report_ids)
              ? t.report_ids.map((v) => String(v))
              : [],
            error_stage: typeof t.error_stage === "string" ? t.error_stage : null,
            error_message: typeof t.error_message === "string" ? t.error_message : null,
            logs: Array.isArray(t.logs) ? t.logs.map((v) => String(v)) : [],
            research_mode:
              typeof t.research_mode === "string" ? (t.research_mode as any) : "general",
            requested_fields: Array.isArray(t.requested_fields)
              ? t.requested_fields.map((v) => String(v))
              : [],
            research_stats:
              t.research_stats && typeof t.research_stats === "object"
                ? (t.research_stats as any)
                : undefined,
            pending_intervention:
              t.pending_intervention && typeof t.pending_intervention === "object"
                ? (t.pending_intervention as any)
                : null,
            intervention_history: Array.isArray(t.intervention_history)
              ? (t.intervention_history as any)
              : [],
            verification:
              t.verification && typeof t.verification === "object"
                ? (t.verification as any)
                : null,
          });
          if (result !== "skipped") counts.tasks++;
        }
      }

      // Steps
      if (body.stepsByTask && typeof body.stepsByTask === "object") {
        for (const [taskId, steps] of Object.entries(
          body.stepsByTask as Record<string, unknown>
        )) {
          if (!Array.isArray(steps)) continue;
          for (const rawStep of steps) {
            if (!rawStep || typeof rawStep !== "object") continue;
            const s = rawStep as Record<string, unknown>;
            if (typeof s.step_index !== "number") continue;
            const inserted = store.importStepIfMissing(ownerId, taskId, {
              step_index: s.step_index,
              action_type:
                s.action_type === "write" || s.action_type === "consequential"
                  ? s.action_type
                  : "readonly",
              tool_name: typeof s.tool_name === "string" ? s.tool_name : undefined,
              description: typeof s.description === "string" ? s.description : "",
              reason: typeof s.reason === "string" ? s.reason : null,
              status: typeof s.status === "string" ? (s.status as any) : "done",
              url: typeof s.url === "string" ? s.url : null,
              screenshot_path:
                typeof s.screenshot_path === "string" ? s.screenshot_path : null,
              timestamp:
                typeof s.timestamp === "string" ? s.timestamp : store.utcNowIso(),
              duration_ms: typeof s.duration_ms === "number" ? s.duration_ms : null,
              error: typeof s.error === "string" ? s.error : null,
              observation_summary:
                typeof s.observation_summary === "string"
                  ? s.observation_summary
                  : null,
            });
            if (inserted) counts.steps++;
          }
        }
      }

      // Reports (rebuild report_data_json from structured records for .xlsx/.csv/.json regeneration)
      if (Array.isArray(body.reports)) {
        for (const rawRep of body.reports) {
          if (!rawRep || typeof rawRep !== "object") continue;
          const r = rawRep as Record<string, unknown>;
          if (
            typeof r.id !== "string" ||
            typeof r.task_id !== "string" ||
            typeof r.filename !== "string"
          ) {
            continue;
          }
          const format: ReportFormat = isValidReportFormat(r.format) ? r.format : "json";
          const reportDataJson = Array.isArray(r.records)
            ? format === "json"
              ? JSON.stringify({ records: r.records }, null, 2)
              : JSON.stringify(r.records)
            : null;
          const resStatus = store.importReportIfMissingOrNewer(ownerId, {
            id: r.id,
            task_id: r.task_id,
            format,
            filename: r.filename,
            source_url: typeof r.source_url === "string" ? r.source_url : null,
            record_count:
              typeof r.record_count === "number"
                ? r.record_count
                : Array.isArray(r.records)
                  ? r.records.length
                  : 0,
            size_bytes: typeof r.size_bytes === "number" ? r.size_bytes : 0,
            created_at:
              typeof r.created_at === "string" ? r.created_at : store.utcNowIso(),
            download_count:
              typeof r.download_count === "number" ? r.download_count : 0,
            last_downloaded_at:
              typeof r.last_downloaded_at === "string" ? r.last_downloaded_at : null,
            report_data_json: reportDataJson,
          });
          if (resStatus !== "skipped") counts.reports++;
        }
      }

      // Approvals
      if (Array.isArray(body.approvals)) {
        for (const rawAppr of body.approvals) {
          if (!rawAppr || typeof rawAppr !== "object") continue;
          const a = rawAppr as Record<string, unknown>;
          if (typeof a.id !== "string" || typeof a.task_id !== "string") continue;
          const resStatus = store.importApprovalIfMissingOrNewer(ownerId, {
            id: a.id,
            task_id: a.task_id,
            step_index: typeof a.step_index === "number" ? a.step_index : 0,
            tool_name: typeof a.tool_name === "string" ? a.tool_name : "action",
            action_type:
              a.action_type === "write" || a.action_type === "consequential"
                ? a.action_type
                : "consequential",
            target_url: typeof a.target_url === "string" ? a.target_url : "",
            description: typeof a.description === "string" ? a.description : "",
            rationale: typeof a.rationale === "string" ? a.rationale : "",
            status:
              a.status === "approved" || a.status === "rejected"
                ? a.status
                : "pending",
            reason: typeof a.reason === "string" ? a.reason : null,
            screenshot_path:
              typeof a.screenshot_path === "string" ? a.screenshot_path : null,
            created_at:
              typeof a.created_at === "string" ? a.created_at : store.utcNowIso(),
            decided_at: typeof a.decided_at === "string" ? a.decided_at : null,
            wait_ms: typeof a.wait_ms === "number" ? a.wait_ms : null,
          });
          if (resStatus !== "skipped") counts.approvals++;
        }
      }

      // Integrations
      if (Array.isArray(body.integrations)) {
        for (const rawInt of body.integrations) {
          if (!rawInt || typeof rawInt !== "object") continue;
          const ig = rawInt as Record<string, unknown>;
          if (
            typeof ig.id !== "string" ||
            typeof ig.name !== "string" ||
            typeof ig.base_url !== "string"
          ) {
            continue;
          }
          const inserted = store.importIntegrationIfMissing(ownerId, {
            id: ig.id,
            name: ig.name,
            base_url: ig.base_url,
            description: typeof ig.description === "string" ? ig.description : "",
            auth_type:
              typeof ig.auth_type === "string" ? (ig.auth_type as any) : "none",
            auth_notes: typeof ig.auth_notes === "string" ? ig.auth_notes : "",
            status:
              typeof ig.status === "string" ? (ig.status as any) : "configured",
            last_checked_at:
              typeof ig.last_checked_at === "string" ? ig.last_checked_at : null,
            created_at:
              typeof ig.created_at === "string" ? ig.created_at : store.utcNowIso(),
          });
          if (inserted) counts.integrations++;
        }
      }

      store.flushStoreNow();
      res.json({ ok: true, imported: counts });
    }
  );

  // ---- Dashboard ----
  app.get("/api/dashboard", requireAuth, async (req: AuthenticatedRequest, res) => {
    const ownerId = req.user!.id;
    const tasks = store.listTasksForOwner(ownerId);
    const approvals = store.listApprovalsForOwner(ownerId);
    const reports = store.listReportsForOwner(ownerId);
    const sessions = await listBrowserSessionsForOwner(ownerId);

    const activeStatuses = new Set([
      "planning",
      "running",
      "waiting_for_approval",
      "awaiting_decision",
      "resuming",
    ]);

    res.json({
      counts: {
        total_tasks: tasks.length,
        running_tasks: tasks.filter((t) => activeStatuses.has(t.status)).length,
        needs_user_action_tasks: tasks.filter((t) => t.status === "needs_user_action").length,
        paused_tasks: tasks.filter((t) => t.status === "paused").length,
        completed_tasks: tasks.filter((t) => t.status === "completed").length,
        partial_tasks: tasks.filter((t) => t.status === "partial").length,
        blocked_tasks: tasks.filter((t) => t.status === "blocked").length,
        failed_tasks: tasks.filter((t) => t.status === "failed").length,
        cancelled_tasks: tasks.filter((t) => t.status === "cancelled").length,
        pending_approvals: approvals.filter((a) => a.status === "pending").length,
        active_sessions: sessions.length,
        total_reports: reports.length,
      },
      recent_tasks: tasks.slice(0, 8),
      pending_approvals: approvals.filter((a) => a.status === "pending").slice(0, 6),
      recent_reports: reports.slice(0, 6),
      active_sessions: sessions,
      storage: store.getStorageMeta(),
      gemini_configured: Boolean(
        (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim()
      ),
    });
  });

  // ---- Tasks API ----
  app.get("/api/tasks", requireAuth, (req: AuthenticatedRequest, res) => {
    const ownerId = req.user!.id;
    let list = store.listTasksForOwner(ownerId);
    const statusFilter = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";

    if (statusFilter && statusFilter !== "all") {
      list = list.filter((t) => t.status === statusFilter);
    }
    if (q) {
      list = list.filter(
        (t) =>
          (t.short_title || "").toLowerCase().includes(q) ||
          t.instruction.toLowerCase().includes(q) ||
          (t.objective || "").toLowerCase().includes(q) ||
          (t.target_url || "").toLowerCase().includes(q) ||
          (t.current_url || "").toLowerCase().includes(q)
      );
    }
    res.json(list);
  });

  app.post("/api/tasks", requireAuth, async (req: AuthenticatedRequest, res) => {
    const ownerId = req.user!.id;
    const instruction = String(req.body?.instruction ?? "").trim();
    const rawTargetUrl =
      typeof req.body?.target_url === "string"
        ? req.body.target_url.trim()
        : typeof req.body?.targetUrl === "string"
          ? req.body.targetUrl.trim()
          : "";

    if (!instruction) {
      res.status(400).json({ detail: "instruction is required." });
      return;
    }

    const settings = store.getUserSettings(ownerId);
    const existingSessions = await listBrowserSessionsForOwner(ownerId);
    if (existingSessions.length >= settings.max_concurrent_sessions) {
      res.status(429).json({
        detail: `Concurrent browser session limit reached (${settings.max_concurrent_sessions}). Close or wait for an active session to finish.`,
      });
      return;
    }

    let explicitTargetUrl: string | null = null;
    if (rawTargetUrl) {
      const check = await validateNavigationUrl(rawTargetUrl, {
        appPort: PORT,
        blockPrivateNetworks: settings.block_private_networks,
      });
      if (!check.allowed) {
        res.status(400).json({
          detail: `Target URL blocked by safety policy: ${check.reason}`,
        });
        return;
      }
      explicitTargetUrl = check.normalizedUrl || rawTargetUrl;
    }

    const requestedBrowserType = normalizeTaskBrowserType(
      req.body?.browser_type ?? req.body?.browserType
    );
    const requestedProfileId =
      typeof req.body?.browser_profile_id === "string" && req.body.browser_profile_id.trim()
        ? req.body.browser_profile_id.trim().slice(0, 80)
        : null;
    const useDedicatedEdgeFallback = Boolean(
      req.body?.use_dedicated_edge_fallback ?? req.body?.useDedicatedEdgeFallback
    );

    if (requestedBrowserType === "my_edge") {
      const routePreview = await resolveBrowserRoute({
        requestedBrowserType,
        requestedProfileId,
        useDedicatedFallback: useDedicatedEdgeFallback,
      });
      if (!routePreview.allowed && routePreview.status === "cloud_mode_blocked") {
        res.status(400).json({
          detail: routePreview.error || routePreview.message,
          browser_connection_status: routePreview.status,
          recovery_instructions: routePreview.recovery_instructions,
          can_use_dedicated_fallback: routePreview.can_use_dedicated_fallback,
        });
        return;
      }
    }

    await resolveFirebaseAuthForRequest(req).catch(() => null);

    const task = launchTaskRun({
      ownerId,
      instruction,
      explicitTargetUrl,
      originUrl: getOriginUrl(req),
      browserType: requestedBrowserType,
      browserProfileId: requestedProfileId,
      useDedicatedEdgeFallback,
    });

    res.status(201).json(task);
  });

  app.get("/api/tasks/:taskId", requireAuth, (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    res.json(buildTaskDetail(task.id));
  });

  app.delete("/api/tasks/:taskId", requireAuth, async (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    const rt = taskRuntimes.get(task.id);
    if (rt) {
      rt.control.cancelled = true;
      wakeResumeWaiters(rt.control);
      if (rt.control.pendingDecisionResolver) {
        const resolver = rt.control.pendingDecisionResolver;
        rt.control.pendingDecisionResolver = null;
        resolver("finish_with_current");
      }
      resolvePendingApproval(task.id, {
        decision: "reject",
        reason: "Task deleted by user.",
      });
    }
    if (task.session_id) {
      await releaseBrowserSession(task.session_id, task.id);
    }
    const fbAuth = await resolveFirebaseAuthForRequest(req).catch(() => null);
    if (fbAuth) {
      await deleteTaskScreenshotsFromFirestore({
        idToken: fbAuth.idToken,
        firebaseUid: fbAuth.firebaseUid,
        taskId: task.id,
      }).catch(() => {});
    }
    store.deleteTaskForOwner(task.id, req.user!.id);
    taskRuntimes.delete(task.id);
    res.json({ ok: true });
  });

  app.post("/api/tasks/:taskId/approve", requireAuth, (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      res.status(409).json({ detail: `Task is already ${task.status}.` });
      return;
    }
    const rawDecision = req.body?.decision;
    if (rawDecision !== "approve" && rawDecision !== "reject") {
      res.status(400).json({ detail: "decision must be 'approve' or 'reject'." });
      return;
    }
    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim() : null;
    const resolved = resolvePendingApproval(task.id, { decision: rawDecision, reason });
    if (!resolved) {
      res.status(409).json({
        detail: "No active live approval gate is waiting for this task.",
      });
      return;
    }
    res.json({ ok: true });
  });

  app.post("/api/tasks/:taskId/decision", requireAuth, (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      res.status(409).json({
        detail: `Task is already ${task.status} and no longer awaits a decision.`,
      });
      return;
    }
    const action = req.body?.action as DiscoveryDecisionAction | undefined;
    if (
      action !== "continue_searching" &&
      action !== "process_discovered" &&
      action !== "finish_with_current"
    ) {
      res.status(400).json({
        detail:
          "action must be 'continue_searching', 'process_discovered', or 'finish_with_current'.",
      });
      return;
    }
    const rt = taskRuntimes.get(task.id);
    if (!rt || !rt.control.pendingDecisionResolver) {
      res.status(409).json({
        detail: "No discovery decision checkpoint is currently awaiting input.",
      });
      return;
    }
    const resolver = rt.control.pendingDecisionResolver;
    rt.control.pendingDecisionResolver = null;
    rt.control.awaitingDecision = false;
    resolver(action);
    res.json({ ok: true, action, task: store.getTask(task.id) });
  });

  app.post("/api/tasks/:taskId/intervention", requireAuth, async (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      res.status(409).json({
        detail: `Task is already ${task.status} and cannot process an intervention action.`,
      });
      return;
    }
    const validActions: ReadonlySet<InterventionAction> = new Set([
      "take_over_browser",
      "continue_automatically",
      "retry",
      "finish_partial",
      "stop_task",
    ]);
    const action = req.body?.action as InterventionAction | undefined;
    if (!action || !validActions.has(action)) {
      res.status(400).json({
        detail:
          "action must be one of 'take_over_browser', 'continue_automatically', 'retry', 'finish_partial', or 'stop_task'.",
      });
      return;
    }
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 1000) : undefined;
    const rt = taskRuntimes.get(task.id);

    if (rt && rt.control.pendingInterventionResolver) {
      if (
        task.pending_intervention?.available_actions?.length &&
        !task.pending_intervention.available_actions.includes(action)
      ) {
        res.status(400).json({
          detail: `Action '${action}' is not available for this obstacle.`,
        });
        return;
      }
      const resolver = rt.control.pendingInterventionResolver;
      rt.control.pendingInterventionResolver = null;
      resolver({ action, note });
      res.json({ ok: true, action, task: store.getTask(task.id) });
      return;
    }

    // Fallback when task survived a server restart in 'needs_user_action' without an active runtime resolver
    if (task.status !== "needs_user_action") {
      res.status(409).json({
        detail: "Task is not currently waiting for human intervention.",
      });
      return;
    }

    const nowIso = store.utcNowIso();
    const updatedHistory = (task.intervention_history || []).map((ev, idx, arr) =>
      !ev.resolved && idx === arr.length - 1
        ? {
            ...ev,
            decision: action,
            decision_note: note || null,
            resolved: true,
            resumed_cleanly: action === "retry",
            resolved_at: nowIso,
          }
        : ev
    );

    if (action === "finish_partial" || action === "stop_task") {
      const unresolvedFromPending = task.pending_intervention
        ? {
            detected: true,
            kind: task.pending_intervention.obstacle_kind,
            title: task.pending_intervention.title,
            explanation: task.pending_intervention.explanation,
            requiresHuman: true,
            recoverableAutomatically: false,
            availableActions: task.pending_intervention.available_actions,
            recommendedAction: task.pending_intervention.recommended_action,
          }
        : null;
      const verification: VerificationRecord = evaluateGoalCompletion({
        taskId: task.id,
        instruction: task.instruction,
        additionalInstructions: task.additional_instructions || [],
        researchMode: task.research_mode || "general",
        reportRequested: (task.report_ids || []).length > 0,
        requestedFields: task.requested_fields || [],
        hadRealBrowserSession: true,
        finalObservation: task.current_url
          ? {
              url: task.current_url,
              title: task.short_title || "",
              visibleText: "",
              authChallengeDetected: null,
              accessBlockedReason: null,
            }
          : null,
        visitedUrls: task.current_url ? [task.current_url] : [],
        recordedSteps: store.listSteps(task.id),
        extractedRecords: task.extracted_records || [],
        reports: store.listReportsForTask(task.id),
        taskDownloads: store.listDownloadsForOwner(req.user!.id, { taskId: task.id }),
        browserDownloads: [],
        interventionHistory: updatedHistory,
        unresolvedObstacle: unresolvedFromPending,
        userStoppedAction: action === "finish_partial" ? "finish_partial" : "stop_task",
        userStopNote: note || null,
      });
      const targetStatus = verification.final_decision || (action === "finish_partial" ? "partial" : "blocked");
      const updated = store.updateTask(
        task.id,
        {
          status: targetStatus,
          pending_intervention: null,
          intervention_history: updatedHistory,
          verification,
          completed_at: nowIso,
        },
        true
      );
      broadcast(task.id, {
        type: "task_complete",
        status: targetStatus,
        task: updated,
        reports: store.listReportsForTask(task.id),
      });
      res.json({ ok: true, action, task: updated });
      return;
    }

    if (action === "retry") {
      const archived = store.updateTask(
        task.id,
        {
          status: (task.extracted_records?.length || task.report_ids?.length) ? "partial" : "blocked",
          pending_intervention: null,
          intervention_history: updatedHistory,
          completed_at: nowIso,
          verification: {
            passed: false,
            gate_verified: true,
            final_decision: (task.extracted_records?.length || task.report_ids?.length) ? "partial" : "blocked",
            incomplete_requirements: ["Original live session restarted; started fresh retry run."],
            browser_evidence: task.current_url ? [`Last URL before restart: ${task.current_url}`] : [],
            summary: "Restarted fresh run after backend restart.",
          },
        },
        true
      );
      const rerunTask = launchTaskRun({
        ownerId: req.user!.id,
        instruction: task.instruction,
        explicitTargetUrl: task.target_url,
        originUrl: getOriginUrl(req),
      });
      res.json({ ok: true, action, task: archived, rerun_task: rerunTask });
      return;
    }

    res.status(409).json({
      detail:
        "The live browser session closed during a previous restart. Choose Retry (to launch a fresh run), Finish Partial, or Stop Task.",
    });
  });

  function continueCompletedTask(params: {
    original: NonNullable<ReturnType<typeof store.getTask>>;
    ownerId: string;
    followUpInstruction?: string | null;
    originUrl: string;
  }) {
    const { original, ownerId, originUrl } = params;
    const prevAttemptNum = original.attempt_number ?? 1;
    const nextAttemptNum = prevAttemptNum + 1;
    const priorHistory = Array.isArray(original.attempt_history) ? [...original.attempt_history] : [];
    const priorSummary =
      original.verification?.summary ||
      original.error_message ||
      `Previous attempt ended with status=${original.status}.`;
    priorHistory.push({
      attempt_number: prevAttemptNum,
      task_id: original.id,
      status: original.status,
      instruction_summary: params.followUpInstruction
        ? params.followUpInstruction.slice(0, 240)
        : original.instruction.slice(0, 240),
      started_at: original.started_at || original.created_at,
      completed_at: original.completed_at,
      step_count: original.current_step_index ?? 0,
      verification_summary: priorSummary.slice(0, 400),
    });

    const inheritedInstructions = (original.additional_instructions || []).map((item) => ({ ...item }));
    const followUpClean = typeof params.followUpInstruction === "string" ? params.followUpInstruction.trim() : "";
    let followUpItem: {
      id: string;
      text: string;
      created_at: string;
      status: "received";
      status_note: string;
      attempt_number: number;
    } | null = null;
    if (followUpClean) {
      followUpItem = {
        id: crypto.randomUUID(),
        text: followUpClean.slice(0, 2000),
        created_at: store.utcNowIso(),
        status: "received",
        status_note: `Queued for continuation attempt #${nextAttemptNum}.`,
        attempt_number: nextAttemptNum,
      };
      inheritedInstructions.push(followUpItem);
    }

    const priorContextNote = [
      `CONTINUATION ATTEMPT #${nextAttemptNum} (linked to previous ${original.status} task ${original.id}, attempt #${prevAttemptNum}):`,
      `Previous final URL: ${original.current_url || original.target_url || "(none)"}`,
      `Previous outcome summary: ${priorSummary}`,
      followUpClean
        ? `NEW FOLLOW-UP INSTRUCTION: "${followUpClean}". Build upon the previous attempt and preserve its context.`
        : "Continue from the previous attempt's state and verify any remaining objectives.",
    ].join("\n");

    const continuedTask = launchTaskRun({
      ownerId,
      instruction: original.instruction,
      explicitTargetUrl: original.current_url || original.target_url || null,
      originUrl,
      parentTaskId: original.parent_task_id || original.id,
      attemptNumber: nextAttemptNum,
      attemptHistory: priorHistory,
      additionalInstructions: inheritedInstructions,
      reuseTaskTab: Boolean(original.assigned_tab?.page_id),
      preferredPageId: original.assigned_tab?.page_id ?? null,
      allowConcurrentTabs: true,
      initialRecords: Array.isArray(original.extracted_records) ? original.extracted_records : [],
      priorContextNote,
      browserType: original.browser_type === "my_edge" ? "my_edge" : "managed",
      browserProfileId: original.browser_profile_id ?? null,
      useDedicatedEdgeFallback: Boolean(original.browser_use_dedicated_fallback),
    });

    return { continuedTask, followUpItem };
  }

  app.post(
    "/api/tasks/:taskId/continue",
    requireAuth,
    (req: AuthenticatedRequest, res) => {
      const task = getOwnedTask(req.params.taskId, req.user!.id, res);
      if (!task) return;
      if (task.status !== "completed" && task.status !== "partial" && task.status !== "needs_user_action") {
        res.status(409).json({
          detail: `Task is currently "${task.status}". Continue Task is available for completed, partial, or needs_user_action tasks.`,
        });
        return;
      }
      const rawText =
        typeof req.body?.instruction === "string"
          ? req.body.instruction
          : typeof req.body?.text === "string"
            ? req.body.text
            : "";
      const originUrl = `${req.protocol}://${req.get("host")}`;
      const { continuedTask, followUpItem } = continueCompletedTask({
        original: task,
        ownerId: req.user!.id,
        followUpInstruction: rawText || null,
        originUrl,
      });
      res.status(201).json({
        ok: true,
        continued: true,
        parent_task_id: task.id,
        attempt_number: continuedTask.attempt_number ?? 2,
        item: followUpItem,
        task: continuedTask,
      });
    }
  );

  async function submitAdditionalInstructionForTask(params: {
    task: NonNullable<ReturnType<typeof store.getTask>>;
    ownerId: string;
    text: string;
    clientRequestId?: string | null;
    originUrl: string;
  }): Promise<{
    httpStatus: number;
    payload: Record<string, unknown>;
  }> {
    const { task, ownerId, originUrl } = params;
    const cleaned = params.text.trim();
    if (!cleaned) {
      return {
        httpStatus: 400,
        payload: { detail: "Please enter an additional instruction." },
      };
    }
    if (cleaned.length > 2000) {
      return {
        httpStatus: 400,
        payload: { detail: "Additional instruction must be 2000 characters or less." },
      };
    }

    const clientRequestId =
      typeof params.clientRequestId === "string" && params.clientRequestId.trim()
        ? params.clientRequestId.trim().slice(0, 128)
        : null;

    const launchContinuationNow = () => {
      const { continuedTask, followUpItem } = continueCompletedTask({
        original: task,
        ownerId,
        followUpInstruction: cleaned,
        originUrl,
      });
      return {
        httpStatus: 201,
        payload: {
          ok: true,
          continued: true,
          auto_resumed: true,
          instant_execution: true,
          duplicate: false,
          parent_task_id: task.id,
          item: followUpItem,
          additional_instructions: continuedTask.additional_instructions || [],
          task: continuedTask,
        },
      };
    };

    // Terminal / blocked states immediately launch a linked continuation run preserving prior context
    if (
      task.status === "completed" ||
      task.status === "partial" ||
      task.status === "blocked" ||
      task.status === "failed" ||
      task.status === "cancelled"
    ) {
      return launchContinuationNow();
    }

    const rt = taskRuntimes.get(task.id);
    // If the live execution loop is no longer running (e.g. after a backend restart),
    // immediately spin up a linked continuation attempt so the instruction executes right away.
    if (!rt || rt.control.cancelled) {
      return launchContinuationNow();
    }

    const isActivelyRunning =
      task.status === "running" || task.status === "planning" || task.status === "resuming";
    const initialStatus = isActivelyRunning ? "processing" : "resuming";

    const saved = store.appendAdditionalInstruction(task.id, ownerId, cleaned, {
      status: initialStatus,
      statusNote: isActivelyRunning
        ? "Delivered instantly to the active agent."
        : "Waking agent immediately to execute instruction.",
      clientRequestId,
    });
    if (!saved) {
      return {
        httpStatus: 404,
        payload: { detail: "Task not found or access denied." },
      };
    }

    // Deduplicated submission: return existing item immediately without double-waking
    if (saved.duplicate) {
      return {
        httpStatus: 200,
        payload: {
          ok: true,
          duplicate: true,
          auto_resumed: false,
          instant_execution: false,
          blocked_by_security: false,
          reconnection_required: false,
          reason: saved.item.blocked_reason || null,
          item: saved.item,
          additional_instructions: saved.task.additional_instructions || [],
          task: saved.task,
        },
      };
    }

    if (!Array.isArray(rt.control.additionalInstructions)) {
      rt.control.additionalInstructions = [];
    }
    const existingRuntimeIdx = rt.control.additionalInstructions.findIndex(
      (item) => item.id === saved.item.id
    );
    if (existingRuntimeIdx >= 0) {
      rt.control.additionalInstructions[existingRuntimeIdx] = saved.item;
    } else {
      rt.control.additionalInstructions.push(saved.item);
    }
    rt.control.instructionRevision = (rt.control.instructionRevision || 0) + 1;
    rt.control.instructionWakePending = true;

    let autoResumed = false;
    let responseTask = saved.task;
    let responseItem = saved.item;

    // Wake ANY waiting/paused/blocked execution state immediately so the agent reads and executes the new instruction right away.
    // Safety: For waiting_for_approval, we REJECT (never auto-approve) the pending consequential action so the agent skips it and acts on the new user instruction.
    if (task.status === "waiting_for_approval") {
      resolvePendingApproval(task.id, {
        decision: "reject",
        reason: "__SUPERSEDED_BY_INSTRUCTION__",
      });
      rt.control.paused = false;
      rt.control.manualTakeover = false;
      wakeResumeWaiters(rt.control);
      autoResumed = true;
    } else if (task.status === "needs_user_action" && rt.control.pendingInterventionResolver) {
      const iResolver = rt.control.pendingInterventionResolver;
      rt.control.pendingInterventionResolver = null;
      rt.control.paused = false;
      rt.control.manualTakeover = false;
      wakeResumeWaiters(rt.control);
      iResolver({ action: "continue_automatically", note: cleaned });
      autoResumed = true;
    } else if (task.status === "awaiting_decision" && rt.control.pendingDecisionResolver) {
      const dResolver = rt.control.pendingDecisionResolver;
      rt.control.pendingDecisionResolver = null;
      rt.control.awaitingDecision = false;
      rt.control.paused = false;
      wakeResumeWaiters(rt.control);
      dResolver("continue_searching");
      autoResumed = true;
    } else if (
      task.status === "paused" ||
      rt.control.paused ||
      rt.control.manualTakeover ||
      rt.control.resumeWaiters.length > 0
    ) {
      rt.control.paused = false;
      rt.control.manualTakeover = false;
      wakeResumeWaiters(rt.control);
      autoResumed = true;
    } else {
      // Defensive wake in case a loop entered a wait between status read and persist
      wakeResumeWaiters(rt.control);
    }

    if (autoResumed) {
      const liveSession = await findLiveSessionForTask(ownerId, task);
      if (liveSession) {
        setSessionStatus(liveSession.id, "active");
      }
      responseTask = store.updateTask(
        task.id,
        {
          status: "running",
          manual_takeover: false,
          ...(liveSession ? { session_id: liveSession.id } : {}),
        },
        true
      );
      broadcast(task.id, { type: "task_status", status: "running", task: responseTask });
    }

    broadcast(task.id, {
      type: "additional_instruction",
      item: responseItem,
      additional_instructions: responseTask.additional_instructions || [],
      auto_resumed: autoResumed,
      instant_execution: true,
      blocked_by_security: false,
      reconnection_required: false,
      reason: null,
      task: responseTask,
    });

    return {
      httpStatus: 201,
      payload: {
        ok: true,
        duplicate: false,
        auto_resumed: autoResumed,
        instant_execution: true,
        blocked_by_security: false,
        reconnection_required: false,
        reason: null,
        item: responseItem,
        additional_instructions: responseTask.additional_instructions || [],
        task: responseTask,
      },
    };
  }

  app.post(
    "/api/tasks/:taskId/additional-instructions",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const task = getOwnedTask(req.params.taskId, req.user!.id, res);
      if (!task) return;
      const rawText =
        typeof req.body?.instruction === "string"
          ? req.body.instruction
          : typeof req.body?.text === "string"
            ? req.body.text
            : "";
      const clientRequestId =
        typeof req.body?.client_request_id === "string"
          ? req.body.client_request_id
          : typeof req.body?.clientRequestId === "string"
            ? req.body.clientRequestId
            : null;
      const originUrl = `${req.protocol}://${req.get("host")}`;
      const result = await submitAdditionalInstructionForTask({
        task,
        ownerId: req.user!.id,
        text: rawText,
        clientRequestId,
        originUrl,
      });
      res.status(result.httpStatus).json(result.payload);
    }
  );

  app.get("/api/tasks/:taskId/tab", requireAuth, (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    const live = findTaskTabBindingForOwner(req.user!.id, task.id);
    res.json({
      task_id: task.id,
      session_id: live?.session.id ?? task.session_id ?? null,
      assigned_tab: live?.binding ?? task.assigned_tab ?? null,
      is_live: Boolean(live && live.binding.status !== "closed"),
    });
  });

  app.post("/api/tasks/:taskId/focus-tab", requireAuth, async (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    const focused = await focusTaskTab(req.user!.id, task.id);
    if (!focused) {
      res.status(404).json({
        detail: "The browser tab assigned to this task is no longer open.",
      });
      return;
    }
    store.updateTask(task.id, { assigned_tab: focused.binding });
    broadcast(task.id, {
      type: "task_tab_updated",
      task_id: task.id,
      session_id: focused.sessionId,
      assigned_tab: focused.binding,
    });
    res.json({ ok: true, session_id: focused.sessionId, assigned_tab: focused.binding });
  });

  app.get(
    "/api/tasks/:taskId/playback-diagnostics",
    requireAuth,
    (req: AuthenticatedRequest, res) => {
      const task = getOwnedTask(req.params.taskId, req.user!.id, res);
      if (!task) return;
      res.json({
        task_id: task.id,
        playback_diagnostics: task.playback_diagnostics ?? null,
      });
    }
  );

  app.post(
    "/api/tasks/:taskId/playback-diagnostics",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const task = getOwnedTask(req.params.taskId, req.user!.id, res);
      if (!task) return;
      const liveTab = findTaskTabBindingForOwner(req.user!.id, task.id);
      const liveSession =
        liveTab?.session ?? (await findLiveSessionForTask(req.user!.id, task));
      if (!liveSession) {
        res.status(409).json({
          detail: "No live browser tab is open for this task to inspect playback.",
        });
        return;
      }
      try {
        const page =
          (liveTab?.binding.page_id
            ? liveSession.pageById.get(liveTab.binding.page_id)
            : null) ?? getActivePageForSession(liveSession);
        if (!page || page.isClosed()) {
          res.status(409).json({ detail: "The assigned browser tab is closed." });
          return;
        }
        const diagnostics = await verifyVideoPlayback(page, {
          taskId: task.id,
          attemptNumber: task.attempt_number ?? 1,
          browserVersion: liveSession.browserVersion,
          observationWindowMs: Math.min(Math.max(Number(req.body?.window_ms) || 5000, 1200), 15000),
          pollIntervalMs: 1000,
          maxRecoveryAttempts: req.body?.recover === false ? 0 : 2,
          autoStartIfPaused: req.body?.auto_start !== false,
        });
        const updated = store.updateTask(task.id, { playback_diagnostics: diagnostics }, true);
        broadcast(task.id, {
          type: "playback_diagnostics",
          task_id: task.id,
          diagnostics,
          task: updated,
        });
        res.json({ ok: true, playback_diagnostics: diagnostics, task: updated });
      } catch (err) {
        res.status(500).json({
          detail: err instanceof Error ? err.message : "Failed to run playback diagnostics.",
        });
      }
    }
  );

  app.post("/api/tasks/:taskId/pause", requireAuth, (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      res.status(409).json({ detail: `Task is already ${task.status} and cannot be paused.` });
      return;
    }
    if (task.status === "awaiting_decision") {
      res.status(409).json({
        detail:
          "Task is paused awaiting your discovery decision. Choose Continue Searching, Process Discovered Products, or Finish With Current Results.",
      });
      return;
    }
    const rt = taskRuntimes.get(task.id);
    if (!rt || rt.control.cancelled) {
      res.status(409).json({ detail: "Task has no active execution context to pause." });
      return;
    }
    if (task.status === "paused") {
      res.json({ ok: true, task });
      return;
    }
    rt.control.paused = true;
    const updated = store.updateTask(task.id, { status: "paused" }, true);
    if (task.session_id) setSessionStatus(task.session_id, "paused");
    broadcast(task.id, { type: "task_status", task: updated });
    res.json({ ok: true, task: updated });
  });

  app.post("/api/tasks/:taskId/resume", requireAuth, async (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      res.status(409).json({ detail: `Task is already ${task.status} and cannot be resumed.` });
      return;
    }
    if (task.status === "awaiting_decision") {
      res.status(409).json({
        detail:
          "Task is waiting for your discovery decision. Select Continue Searching, Process Discovered Products, or Finish With Current Results.",
      });
      return;
    }
    const rt = taskRuntimes.get(task.id);
    const liveSession = await findLiveSessionForTask(req.user!.id, task);
    if (!rt || !liveSession) {
      res.status(409).json({
        detail:
          "Live browser session is no longer active. Use Rerun Task to start a fresh run with the same instruction.",
      });
      return;
    }
    rt.control.paused = false;
    rt.control.manualTakeover = false;
    wakeResumeWaiters(rt.control);
    const updated = store.updateTask(
      task.id,
      { status: "running", manual_takeover: false, session_id: liveSession.id },
      true
    );
    setSessionStatus(liveSession.id, "active");
    broadcast(task.id, { type: "task_status", task: updated });
    res.json({ ok: true, task: updated });
  });

  app.post("/api/tasks/:taskId/cancel", requireAuth, async (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      res.status(409).json({ detail: `Task is already ${task.status}.` });
      return;
    }
    const rt = taskRuntimes.get(task.id);
    if (rt) {
      rt.control.cancelled = true;
      rt.control.paused = false;
      rt.control.manualTakeover = false;
      rt.control.awaitingDecision = false;
      wakeResumeWaiters(rt.control);
      if (rt.control.pendingDecisionResolver) {
        const resolver = rt.control.pendingDecisionResolver;
        rt.control.pendingDecisionResolver = null;
        resolver("finish_with_current");
      }
      if (rt.control.pendingInterventionResolver) {
        const iResolver = rt.control.pendingInterventionResolver;
        rt.control.pendingInterventionResolver = null;
        iResolver({ action: "stop_task", note: "Cancelled by operator." });
      }
      resolvePendingApproval(task.id, {
        decision: "reject",
        reason: "Task cancelled by operator.",
      });
    }
    const liveSession = await findLiveSessionForTask(req.user!.id, task);
    if (liveSession) {
      await releaseBrowserSession(liveSession.id, task.id);
    } else if (task.session_id) {
      await releaseBrowserSession(task.session_id, task.id);
    }
    const cancelledHistory = (task.intervention_history || []).map((ev) =>
      ev.resolved
        ? ev
        : {
            ...ev,
            decision: "cancelled" as const,
            resolved: true,
            resumed_cleanly: false,
            resolved_at: store.utcNowIso(),
          }
    );
    const updated = store.updateTask(
      task.id,
      {
        status: "cancelled",
        manual_takeover: false,
        pending_decision: null,
        pending_intervention: null,
        intervention_history: cancelledHistory,
        session_id: null,
        completed_at: store.utcNowIso(),
      },
      true
    );
    broadcast(task.id, { type: "task_cancelled", task: updated });
    res.json({ ok: true, task: updated });
  });

  app.post("/api/tasks/:taskId/takeover", requireAuth, async (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      res.status(409).json({ detail: `Task is already ${task.status}.` });
      return;
    }
    if (task.status === "awaiting_decision") {
      res.status(409).json({
        detail: "Choose a discovery continuation option before taking over the browser.",
      });
      return;
    }
    const rt = taskRuntimes.get(task.id);
    const liveSession = await findLiveSessionForTask(req.user!.id, task);
    if (!rt || !liveSession) {
      res.status(409).json({
        detail: "No active live browser session is available for manual takeover.",
      });
      return;
    }
    rt.control.paused = true;
    rt.control.manualTakeover = true;
    if (rt.pendingApproval) {
      resolvePendingApproval(task.id, {
        decision: "reject",
        reason: "__MANUAL_TAKEOVER__",
      });
    }
    setSessionStatus(liveSession.id, "manual_takeover");
    const updated = store.updateTask(
      task.id,
      { status: "paused", manual_takeover: true, session_id: liveSession.id },
      true
    );
    store.appendTaskLog(task.id, "Manual browser takeover enabled by operator.");
    broadcast(task.id, { type: "task_status", task: updated });
    res.json({ ok: true, task: updated, session_id: liveSession.id });
  });

  app.post("/api/tasks/:taskId/return-control", requireAuth, async (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      res.status(409).json({ detail: `Task is already ${task.status}.` });
      return;
    }
    const rt = taskRuntimes.get(task.id);
    const session = await findLiveSessionForTask(req.user!.id, task);
    if (!rt || !session) {
      res.status(409).json({
        detail: "Live browser session is no longer active.",
      });
      return;
    }

    try {
      await waitForPageSettle(session, 5_000);
      const freshObs = await observePage(session);
      const liveUrl = freshObs.url;

      const prevOrigin = task.auth_handoff?.originating_url || task.target_url || null;
      const restriction = detectAccessRestriction({
        url: liveUrl,
        previousUrl: prevOrigin,
        originatingUrl: prevOrigin,
        title: freshObs.title,
        visibleText: freshObs.visibleText,
        authChallengeDetected: freshObs.authChallengeDetected,
        accessBlockedReason: freshObs.accessBlockedReason,
      });

      const obstacleAfterTakeover = detectRuntimeObstacle({
        observation: freshObs,
        previousUrl: prevOrigin,
        originatingUrl: prevOrigin,
        trackedDownloads: session.trackedDownloads,
        hasPartialProgress: (task.extracted_records?.length || 0) > 0,
      });

      let ssoVerification: ReturnType<typeof verifyThirdPartyAuthTransition> | null = null;
      let nextHandoff = task.auth_handoff ? { ...task.auth_handoff } : null;
      if (nextHandoff?.kind === "third_party_google_sso") {
        const postSnap = await captureThirdPartyAuthSnapshot(
          { page: getActivePageForSession(session) },
          freshObs
        ).catch(() => null);
        if (postSnap) {
          ssoVerification = verifyThirdPartyAuthTransition({
            before: {
              url: nextHandoff.pre_takeover_url || "",
              cookieCount: nextHandoff.pre_takeover_cookie_count ?? 0,
              cookieNamesHash: nextHandoff.pre_takeover_cookie_names_hash || "",
              hasLoginPrompt: nextHandoff.pre_takeover_had_login_prompt ?? true,
            },
            after: postSnap,
            originatingHost: nextHandoff.originating_host,
          });
          nextHandoff.status =
            ssoVerification.status === "still_blocked" ? "awaiting_user" : ssoVerification.status;
          nextHandoff.verification_evidence = ssoVerification.evidence;
          nextHandoff.reason = ssoVerification.reason;
          nextHandoff.updated_at = store.utcNowIso();
        }
      }

      const ssoStillBlocked =
        ssoVerification !== null &&
        (ssoVerification.status === "still_blocked" || ssoVerification.status === "needs_user_action");

      const blockingObstacleRemains =
        ssoStillBlocked ||
        (obstacleAfterTakeover.detected &&
          (obstacleAfterTakeover.kind === "captcha" ||
            obstacleAfterTakeover.kind === "mfa_otp" ||
            obstacleAfterTakeover.kind === "login_required" ||
            obstacleAfterTakeover.kind === "google_oauth_handoff" ||
            obstacleAfterTakeover.kind === "third_party_google_sso" ||
            obstacleAfterTakeover.kind === "payment_confirmation" ||
            obstacleAfterTakeover.kind === "permission_request" ||
            obstacleAfterTakeover.kind === "bot_protection"));

      const AUTH_STEP_TOOLS = new Set([
        "auth_challenge",
        "google_oauth_handoff",
        "third_party_google_sso",
      ]);
      const findMatchingPausedAuthStep = () => {
        const existingSteps = store.listSteps(task.id);
        if (nextHandoff?.step_index != null) {
          const byIdx = existingSteps.find((s) => s.step_index === nextHandoff!.step_index);
          if (byIdx) return byIdx;
        }
        return [...existingSteps]
          .reverse()
          .find((s) => s.status === "paused" && s.tool_name && AUTH_STEP_TOOLS.has(s.tool_name));
      };

      if (freshObs.authChallengeDetected || restriction.kind === "google_embedded_auth_blocked" || blockingObstacleRemains) {
        const challenge =
          ssoVerification?.reason ||
          (restriction.kind === "google_embedded_auth_blocked"
            ? restriction.message
            : freshObs.authChallengeDetected ||
              obstacleAfterTakeover.explanation ||
              "Blocking obstacle still active on this page.");
        rt.control.manualTakeover = true;
        rt.control.paused = true;
        setSessionStatus(session.id, "manual_takeover");
        const updated = store.updateTask(
          task.id,
          {
            status: "paused",
            manual_takeover: true,
            current_url: liveUrl,
            ...(nextHandoff ? { auth_handoff: nextHandoff } : {}),
          },
          true
        );
        const lastAuthStep = findMatchingPausedAuthStep();
        if (lastAuthStep) {
          const updatedStep = store.upsertStep(task.id, lastAuthStep.step_index, {
            action_type: lastAuthStep.action_type,
            tool_name: lastAuthStep.tool_name,
            description: `Still paused: ${challenge} Live page is ${liveUrl} — complete verification and click Return Control.`,
            status: "paused",
            url: liveUrl,
          });
          broadcast(task.id, { type: "step_update", step: updatedStep });
        }
        store.appendTaskLog(
          task.id,
          `Operator clicked Return Control, but authentication challenge is still active on ${liveUrl}: ${challenge}`
        );
        broadcast(task.id, { type: "task_status", task: updated });
        res.json({
          ok: true,
          resumed: false,
          auth_still_required: true,
          verification_status: ssoVerification?.status ?? "still_blocked",
          verification_evidence: ssoVerification?.evidence ?? [],
          challenge,
          current_url: liveUrl,
          task: updated,
        });
        return;
      }

      const lastAuthStep = findMatchingPausedAuthStep();
      if (lastAuthStep) {
        const isPartialSso = ssoVerification?.status === "partial";
        const resolvedStep = store.upsertStep(task.id, lastAuthStep.step_index, {
          action_type: lastAuthStep.action_type,
          tool_name: lastAuthStep.tool_name,
          description: isPartialSso
            ? `Returned to ${liveUrl} (partial auth status — could not conclusively verify signed-in session).`
            : `Verified sign-in/verification completed on ${liveUrl}. Resuming task.`,
          status: isPartialSso ? "recovered" : "done",
          url: liveUrl,
        });
        broadcast(task.id, { type: "step_update", step: resolvedStep });
      }

      rt.control.manualTakeover = false;
      rt.control.paused = false;
      setSessionStatus(session.id, "active");
      const updated = store.updateTask(
        task.id,
        {
          status: "resuming",
          manual_takeover: false,
          current_url: liveUrl,
          ...(nextHandoff ? { auth_handoff: nextHandoff } : {}),
        },
        true
      );
      store.appendTaskLog(
        task.id,
        ssoVerification?.status === "partial"
          ? `Operator returned control on ${liveUrl} with PARTIAL auth verification: ${ssoVerification.reason}`
          : `Operator returned control to autonomous agent on live page ${liveUrl} (no active auth challenge detected).`
      );
      broadcast(task.id, { type: "task_status", task: updated });
      wakeResumeWaiters(rt.control);
      res.json({
        ok: true,
        resumed: true,
        auth_still_required: false,
        verification_status: ssoVerification?.status ?? "authenticated",
        verification_evidence: ssoVerification?.evidence ?? [],
        current_url: liveUrl,
        task: updated,
      });
    } catch (err) {
      res.status(500).json({
        detail: err instanceof Error ? err.message : "Failed to inspect live browser session.",
      });
    }
  });

  // Start a fresh live run using a previous task's instruction/target URL
  app.post("/api/tasks/:taskId/rerun", requireAuth, async (req: AuthenticatedRequest, res) => {
    const source = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!source) return;
    await resolveFirebaseAuthForRequest(req).catch(() => null);
    const settings = store.getUserSettings(req.user!.id);
    const existingSessions = await listBrowserSessionsForOwner(req.user!.id);
    if (existingSessions.length >= settings.max_concurrent_sessions) {
      res.status(429).json({
        detail: `Concurrent browser session limit reached (${settings.max_concurrent_sessions}).`,
      });
      return;
    }
    const requestedBrowserType =
      req.body?.browser_type !== undefined || req.body?.browserType !== undefined
        ? normalizeTaskBrowserType(req.body?.browser_type ?? req.body?.browserType)
        : source.browser_type === "my_edge"
          ? "my_edge"
          : "managed";
    const requestedProfileId =
      typeof req.body?.browser_profile_id === "string"
        ? req.body.browser_profile_id.trim().slice(0, 80) || null
        : source.browser_profile_id ?? null;
    const useDedicatedEdgeFallback =
      req.body?.use_dedicated_edge_fallback !== undefined
        ? Boolean(req.body.use_dedicated_edge_fallback)
        : Boolean(source.browser_use_dedicated_fallback);

    if (requestedBrowserType === "my_edge") {
      const routePreview = await resolveBrowserRoute({
        requestedBrowserType,
        requestedProfileId,
        useDedicatedFallback: useDedicatedEdgeFallback,
      });
      if (!routePreview.allowed && routePreview.status === "cloud_mode_blocked") {
        res.status(400).json({
          detail: routePreview.error || routePreview.message,
          browser_connection_status: routePreview.status,
          recovery_instructions: routePreview.recovery_instructions,
        });
        return;
      }
    }

    const task = launchTaskRun({
      ownerId: req.user!.id,
      instruction: source.instruction,
      explicitTargetUrl: source.target_url,
      originUrl: getOriginUrl(req),
      browserType: requestedBrowserType,
      browserProfileId: requestedProfileId,
      useDedicatedEdgeFallback,
    });
    res.status(201).json(task);
  });

  // Global & per-task Cloud Firestore screenshot sync status and migration
  app.get("/api/screenshots/status", requireAuth, async (req: AuthenticatedRequest, res) => {
    let fbAuth = getValidUserFirebaseToken(req.user!.id);
    if (!fbAuth) {
      fbAuth = await resolveFirebaseAuthForRequest(req).catch(() => null);
    }
    const summary = store.getScreenshotSyncSummaryForOwner(req.user!.id);
    res.json({
      ...summary,
      firebase_linked: Boolean(req.user?.firebase_uid),
      firebase_session_active: Boolean(fbAuth),
    });
  });

  app.post("/api/screenshots/migrate", requireAuth, async (req: AuthenticatedRequest, res) => {
    let fbAuth;
    try {
      fbAuth = await resolveFirebaseAuthForRequest(req);
    } catch (err) {
      const status = err instanceof FirebaseContextError ? err.statusCode : 401;
      res.status(status).json({
        detail: err instanceof Error ? err.message : "Firebase authentication verification failed.",
        errorKind: "auth_error",
      });
      return;
    }
    if (!fbAuth) {
      res.status(401).json({
        detail: "Sign in with Google to migrate screenshots to Cloud Firestore.",
        errorKind: "auth_required",
      });
      return;
    }

    const force = Boolean(req.body?.force);
    const probe = Boolean(req.body?.probe);
    const result = await processOwnerScreenshotQueue({
      ownerId: req.user!.id,
      fbAuth,
      force,
      probe,
    });
    res.json(result);
  });

  app.get("/api/tasks/:taskId/screenshots", requireAuth, async (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    const localList = store.listTaskScreenshotsForTask(task.id);
    const byFilename = new Map(localList.map((s) => [s.filename, { ...s }]));
    const queueState = getEffectiveQueueState(req.user!.id);

    const fbAuth = await resolveFirebaseAuthForRequest(req).catch(() => null);
    let cloudError: string | null = null;
    if (fbAuth && !(queueState.paused && queueState.error_category === "daily_quota_exhausted")) {
      try {
        const cloudShots = await listTaskScreenshotsInFirestore({
          idToken: fbAuth.idToken,
          firebaseUid: fbAuth.firebaseUid,
          taskId: task.id,
        });
        for (const cs of cloudShots) {
          const existing = byFilename.get(cs.filename);
          const mappedStatus =
            cs.uploadStatus === "complete"
              ? "synced"
              : cs.uploadStatus === "failed"
                ? "failed"
                : "uploading";
          if (existing) {
            // Never overwrite local quota_exceeded status with generic failed/uploading from Firestore
            if (existing.cloud_status !== "quota_exceeded" || mappedStatus === "synced") {
              existing.cloud_status = mappedStatus;
            }
            existing.cloud_provider = "firestore";
            existing.cloud_screenshot_id = cs.id;
            existing.cloud_chunk_count = cs.chunkCount;
          } else {
            byFilename.set(cs.filename, {
              task_id: task.id,
              filename: cs.filename,
              step_index: cs.stepIndex,
              mime_type: cs.mimeType,
              size_bytes: cs.originalSize,
              sha256: cs.sha256,
              cloud_status: mappedStatus,
              cloud_provider: "firestore",
              cloud_screenshot_id: cs.id,
              cloud_chunk_count: cs.chunkCount,
              cloud_uploaded_at: null,
              cloud_error: null,
              error_category: null,
              retry_count: 0,
              next_retry_at: null,
              duplicate_of: null,
              verified_at: null,
              created_at: cs.createdAtIso,
              has_local_cache: false,
            });
          }
        }
      } catch (err) {
        cloudError = err instanceof Error ? err.message : "Failed listing cloud screenshots.";
      }
    } else if (queueState.paused && queueState.error_category === "daily_quota_exhausted") {
      cloudError = queueState.paused_message || store.QUOTA_PAUSED_BANNER_MESSAGE;
    }

    const items = Array.from(byFilename.values()).sort(
      (a, b) => (a.step_index ?? 999999) - (b.step_index ?? 999999)
    );
    res.json({
      task_id: task.id,
      firebase_session_active: Boolean(fbAuth),
      cloud_error: cloudError,
      queue_state: queueState,
      screenshots: items,
    });
  });

  app.post(
    "/api/tasks/:taskId/screenshots/:filename/sync",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const task = getOwnedTask(req.params.taskId, req.user!.id, res);
      if (!task) return;
      const safeName = path.basename(paramStr(req.params.filename));
      if (!store.isValidScreenshotFilename(safeName)) {
        res.status(400).json({ detail: "Invalid screenshot filename." });
        return;
      }

      let fbAuth;
      try {
        fbAuth = await resolveFirebaseAuthForRequest(req);
      } catch (err) {
        const status = err instanceof FirebaseContextError ? err.statusCode : 401;
        res.status(status).json({
          detail: err instanceof Error ? err.message : "Firebase authentication verification failed.",
        });
        return;
      }
      if (!fbAuth) {
        res.status(401).json({
          detail: "Sign in with Google to sync screenshots to Cloud Firestore.",
        });
        return;
      }

      const storedShot = store.getTaskScreenshot(task.id, safeName);
      if (!storedShot) {
        res.status(404).json({ detail: "Local cached screenshot not found for sync." });
        return;
      }

      const force = Boolean(req.body?.force);
      const probe = Boolean(req.body?.probe);
      const qState = getEffectiveQueueState(req.user!.id);
      if (qState.paused && qState.error_category === "daily_quota_exhausted" && !probe) {
        res.status(429).json({
          detail: qState.paused_message || store.QUOTA_PAUSED_BANNER_MESSAGE,
          cloud_status: "quota_exceeded",
          blocked_by_quota: true,
          error_category: "daily_quota_exhausted",
          resume_after: qState.resume_after,
          queue_state: qState,
        });
        return;
      }

      const queueResult = await processOwnerScreenshotQueue({
        ownerId: req.user!.id,
        fbAuth,
        taskIdFilter: task.id,
        force,
        probe,
      });
      const itemResult = queueResult.results.find(
        (r) => r.task_id === task.id && r.filename === safeName
      );
      const refreshed = store.getTaskScreenshot(task.id, safeName);

      if (refreshed?.cloud_status === "synced") {
        res.json({
          ok: true,
          screenshot_id: refreshed.cloud_screenshot_id,
          chunk_count: refreshed.cloud_chunk_count,
          sha256: refreshed.sha256,
          cloud_status: "synced",
          skipped_duplicate: itemResult?.status === "already_synced",
        });
        return;
      }

      const status = refreshed?.cloud_status || itemResult?.status || "failed";
      const errCat = refreshed?.error_category || itemResult?.error_category || queueResult.error_category || "unknown";
      res.status(status === "quota_exceeded" || queueResult.blocked_by_quota ? 429 : 502).json({
        detail:
          refreshed?.cloud_error ||
          itemResult?.error ||
          queueResult.halted_reason ||
          "Cloud Firestore screenshot upload failed.",
        cloud_status: status,
        blocked_by_quota: queueResult.blocked_by_quota,
        error_category: errCat,
        resume_after: queueResult.resume_after,
        queue_state: queueResult.summary.queue_state,
      });
    }
  );

  // Authenticated screenshot serving: local SQLite/disk cache first, Cloud Firestore chunk reassembly fallback
  app.get(
    "/api/tasks/:taskId/screenshots/:filename",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const task = getOwnedTask(req.params.taskId, req.user!.id, res);
      if (!task) return;
      const requestedFilename = paramStr(req.params.filename);
      const safeName = path.basename(requestedFilename);
      if (!safeName || safeName !== requestedFilename || !store.isValidScreenshotFilename(safeName)) {
        res.status(400).json({ detail: "Invalid screenshot filename." });
        return;
      }
      const taskDir = path.join(store.SCREENSHOTS_DIR, task.id);
      const targetPath = path.join(taskDir, safeName);
      if (!isPathInsideDir(targetPath, store.SCREENSHOTS_DIR)) {
        res.status(400).json({ detail: "Invalid screenshot path." });
        return;
      }

      let fbAuth: ReturnType<typeof getValidUserFirebaseToken> = null;
      let fbAuthError: FirebaseContextError | null = null;
      try {
        fbAuth = await resolveFirebaseAuthForRequest(req);
      } catch (err) {
        fbAuthError =
          err instanceof FirebaseContextError
            ? err
            : new FirebaseContextError("Invalid Firebase authentication token.", 401);
      }

      const forceCloud = req.query.source === "cloud";

      if (!forceCloud) {
        const storedShot = store.getTaskScreenshot(task.id, safeName);
        if (storedShot) {
          try {
            if (!fs.existsSync(targetPath)) {
              fs.mkdirSync(taskDir, { recursive: true });
              fs.writeFileSync(targetPath, storedShot.data);
            }
          } catch {
            // Best-effort disk cache write; still serve directly
          }
          res.setHeader("Content-Type", storedShot.mime_type || "image/png");
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.setHeader("X-Screenshot-Source", "local_cache");
          res.setHeader("X-Screenshot-Cloud-Status", storedShot.cloud_status || "pending");
          if (storedShot.error_category) {
            res.setHeader("X-Screenshot-Error-Category", storedShot.error_category);
          }
          res.setHeader("X-Screenshot-Sha256", storedShot.sha256 || "");
          res.setHeader("X-Screenshot-Chunks", String(storedShot.cloud_chunk_count ?? ""));
          res.setHeader("Cache-Control", "private, max-age=300");
          res.send(storedShot.data);
          return;
        }

        if (fs.existsSync(targetPath)) {
          try {
            const diskBuf = fs.readFileSync(targetPath);
            if (diskBuf.length > 0) {
              const lower = safeName.toLowerCase();
              const mime =
                lower.endsWith(".jpg") || lower.endsWith(".jpeg")
                  ? "image/jpeg"
                  : lower.endsWith(".webp")
                    ? "image/webp"
                    : "image/png";
              const sha = store.computeBufferSha256(diskBuf);
              store.saveTaskScreenshot(task.id, safeName, diskBuf, mime, {
                sha256: sha,
                cloudStatus: "pending",
              });
              res.setHeader("Content-Type", mime);
              res.setHeader("X-Content-Type-Options", "nosniff");
              res.setHeader("X-Screenshot-Source", "local_cache");
              res.setHeader("X-Screenshot-Cloud-Status", "pending");
              res.setHeader("X-Screenshot-Sha256", sha);
              res.setHeader("Cache-Control", "private, max-age=300");
              res.send(diskBuf);
              return;
            }
          } catch {
            // Fall through to Cloud Firestore reconstruction
          }
        }
      }

      if (fbAuthError) {
        res.status(fbAuthError.statusCode).json({
          detail: fbAuthError.message,
          errorKind: "auth_error",
        });
        return;
      }

      if (!fbAuth) {
        res.status(404).json({
          detail:
            "Screenshot is not in local cache. Sign in with your verified Google account to restore it from Cloud Firestore.",
          errorKind: "auth_required",
        });
        return;
      }

      const cloudShot = await downloadScreenshotFromFirestore({
        idToken: fbAuth.idToken,
        firebaseUid: fbAuth.firebaseUid,
        taskId: task.id,
        filename: safeName,
      });

      if (!cloudShot.ok || !cloudShot.buffer) {
        res.status(cloudShot.statusCode || 404).json({
          detail: cloudShot.errorMessage || "Screenshot not found in Cloud Firestore.",
          errorKind: cloudShot.errorKind || "not_found",
        });
        return;
      }

      // Warm local SQLite and disk cache after integrity verification succeeds
      store.saveTaskScreenshot(task.id, safeName, cloudShot.buffer, cloudShot.mimeType || "image/png", {
        sha256: cloudShot.sha256 || null,
        cloudStatus: "synced",
        cloudProvider: "firestore",
        cloudScreenshotId: cloudShot.screenshotId || null,
        cloudChunkCount: cloudShot.chunkCount || null,
        cloudUploadedAt: store.utcNowIso(),
        cloudError: null,
        createdAt: cloudShot.createdAtIso || undefined,
      });
      try {
        fs.mkdirSync(taskDir, { recursive: true });
        fs.writeFileSync(targetPath, cloudShot.buffer);
      } catch {
        // Non-fatal disk cache write failure
      }

      res.setHeader("Content-Type", cloudShot.mimeType || "image/png");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Screenshot-Source", "firestore");
      res.setHeader("X-Screenshot-Cloud-Status", "synced");
      res.setHeader("X-Screenshot-Sha256", cloudShot.sha256 || "");
      res.setHeader("X-Screenshot-Chunks", String(cloudShot.chunkCount || ""));
      res.setHeader("Cache-Control", "private, max-age=300");
      res.send(cloudShot.buffer);
    }
  );

  // ---- Approvals ----
  app.get("/api/approvals", requireAuth, (req: AuthenticatedRequest, res) => {
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    let list = store.listApprovalsForOwner(req.user!.id);
    if (status && status !== "all") {
      list = list.filter((a) => a.status === status);
    }
    res.json(list);
  });

  app.post(
    "/api/approvals/:approvalId/decide",
    requireAuth,
    (req: AuthenticatedRequest, res) => {
      const approval = store.getApproval(paramStr(req.params.approvalId));
      if (!approval) {
        res.status(404).json({ detail: "Approval request not found." });
        return;
      }
      if (approval.owner_id !== req.user!.id) {
        res.status(403).json({ detail: "Access denied." });
        return;
      }
      if (approval.status !== "pending") {
        res.status(409).json({ detail: `Approval already ${approval.status}.` });
        return;
      }
      const rawDecision = req.body?.decision;
      if (rawDecision !== "approve" && rawDecision !== "reject") {
        res.status(400).json({ detail: "decision must be 'approve' or 'reject'." });
        return;
      }
      const reason =
        typeof req.body?.reason === "string" ? req.body.reason.trim() : null;
      const resolved = resolvePendingApproval(approval.task_id, {
        decision: rawDecision,
        reason,
      });
      if (!resolved) {
        // Fallback when backend restarted while approval was pending
        const updated = store.updateApproval(approval.id, {
          status: "rejected",
          reason:
            reason ||
            "Live session no longer active when decision was submitted.",
          decided_at: store.utcNowIso(),
        });
        if (updated) {
          broadcast(approval.task_id, { type: "approval_updated", approval: updated });
        }
        res.status(409).json({
          detail:
            "Live browser session is no longer waiting for this approval. Marked as rejected.",
          approval: updated,
        });
        return;
      }
      res.json({ ok: true });
    }
  );

  // ---- Reports ----
  app.get("/api/tasks/:taskId/report", requireAuth, (req: AuthenticatedRequest, res) => {
    const task = getOwnedTask(req.params.taskId, req.user!.id, res);
    if (!task) return;
    res.json({
      report_json: task.report_json,
      reports: store.listReportsForTask(task.id),
    });
  });

  app.post(
    "/api/tasks/:taskId/reports/generate",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const task = getOwnedTask(req.params.taskId, req.user!.id, res);
      if (!task) return;
      try {
        const requestedFormats = Array.isArray(req.body?.formats)
          ? (req.body.formats
              .map((f: unknown) => String(f || "").trim().toLowerCase())
              .filter(isValidReportFormat) as ReportFormat[])
          : undefined;
        const created = await generateAndStoreReports(
          task,
          task.extracted_records || [],
          {
            formats: requestedFormats && requestedFormats.length > 0 ? requestedFormats : undefined,
            replaceExistingSameFormat: Boolean(req.body?.replace_existing),
          }
        );
        const ids = Array.from(
          new Set([...(task.report_ids || []), ...created.map((r) => r.id)])
        );
        store.updateTask(task.id, { report_ids: ids }, true);
        res.status(201).json(created);
      } catch (err) {
        res.status(500).json({
          detail: err instanceof Error ? err.message : "Failed to generate reports.",
        });
      }
    }
  );

  app.get("/api/reports", requireAuth, (req: AuthenticatedRequest, res) => {
    const list = store.listReportsForOwner(req.user!.id);
    const enriched = list.map((r) => {
      const task = store.getTask(r.task_id);
      return {
        ...r,
        task_instruction: task?.instruction || "(deleted task)",
        task_status: task?.status || "unknown",
      };
    });
    res.json(enriched);
  });

  app.get(
    "/api/reports/:reportId/download",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const report = store.getReportRecord(paramStr(req.params.reportId));
      if (!report) {
        res.status(404).json({ detail: "Report not found." });
        return;
      }
      if (report.owner_id !== req.user!.id) {
        res.status(403).json({ detail: "Access denied." });
        return;
      }
      const safeName = path.basename(report.filename);
      const filePath = path.join(store.REPORTS_DIR, safeName);
      const mime = getMimeTypeForFormat(report.format);

      store.incrementReportDownload(report.id);
      res.setHeader("Content-Type", mime);
      res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
      res.setHeader("X-Content-Type-Options", "nosniff");

      if (isPathInsideDir(filePath, store.REPORTS_DIR) && fs.existsSync(filePath)) {
        res.sendFile(filePath);
        return;
      }

      // Automatically regenerate report from persisted structured records if file was wiped from disk
      try {
        const { buffer, mimeType } = await regenerateReportBuffer(report);
        res.setHeader("Content-Type", mimeType);
        res.send(buffer);
      } catch (err) {
        res.status(500).json({
          detail: err instanceof Error ? err.message : "Failed to regenerate report.",
        });
      }
    }
  );

  // ---- Local Download Bridge ----
  const COMPANION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "companion");

  app.get("/api/downloads/companion/script", requireAuth, (_req, res) => {
    const file = path.resolve(COMPANION_DIR, "z-operator-bridge.mjs");
    if (!isPathInsideDir(file, COMPANION_DIR) || !fs.existsSync(file)) {
      res.status(404).json({ detail: "Companion script not found." });
      return;
    }
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="z-operator-bridge.mjs"');
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(file);
  });

  app.get("/api/downloads/companion/bat", requireAuth, (_req, res) => {
    const file = path.resolve(COMPANION_DIR, "start-windows.bat");
    if (!isPathInsideDir(file, COMPANION_DIR) || !fs.existsSync(file)) {
      res.status(404).json({ detail: "Windows launcher script not found." });
      return;
    }
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="start-windows.bat"');
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(file);
  });

  app.get("/api/downloads/companion/readme", requireAuth, (_req, res) => {
    const file = path.resolve(COMPANION_DIR, "README.md");
    if (!isPathInsideDir(file, COMPANION_DIR) || !fs.existsSync(file)) {
      res.status(404).json({ detail: "Companion README not found." });
      return;
    }
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="README.md"');
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(file);
  });

  app.get("/api/downloads", requireAuth, (req: AuthenticatedRequest, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const taskId = typeof req.query.task_id === "string" ? req.query.task_id : undefined;
    const category = typeof req.query.category === "string" ? req.query.category : undefined;
    const list = store.listDownloadsForOwner(req.user!.id, { status, taskId, category });
    res.json(list);
  });

  app.post("/api/downloads", requireAuth, async (req: AuthenticatedRequest, res) => {
    const ownerId = req.user!.id;
    const settings = store.getUserSettings(ownerId);
    const reportId = typeof req.body?.report_id === "string" ? req.body.report_id.trim() : "";
    const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
    const requestedFilename =
      typeof req.body?.filename === "string" ? req.body.filename.trim() : "";
    const destinationFolder = sanitizeDestinationFolder(req.body?.destination_folder);
    const duplicatePolicy = normalizeDuplicatePolicy(req.body?.duplicate_policy);
    const requireApproval =
      typeof req.body?.require_approval === "boolean" ? req.body.require_approval : false;

    if (reportId) {
      const report = store.getReportRecord(reportId);
      if (!report) {
        res.status(404).json({ detail: "Report not found." });
        return;
      }
      if (report.owner_id !== ownerId) {
        res.status(403).json({ detail: "Access denied." });
        return;
      }
      const safeName = sanitizeFilename(requestedFilename || report.filename);
      const mime = getMimeTypeForFormat(report.format).split(";")[0].trim();
      const now = store.utcNowIso();
      const rec = store.createDownloadRecord({
        id: crypto.randomUUID(),
        owner_id: ownerId,
        task_id: report.task_id,
        report_id: report.id,
        source_url: report.source_url,
        filename: safeName,
        safe_filename: safeName,
        mime_type: mime,
        file_category: detectFileCategory(safeName, mime),
        size_bytes: report.size_bytes,
        bytes_downloaded: report.size_bytes,
        progress: 100,
        status: requireApproval ? "pending_approval" : "ready",
        approval_id: null,
        duplicate_policy: duplicatePolicy,
        destination_folder: destinationFolder,
        local_path: null,
        stored_path: null,
        sha256: null,
        error_message: null,
        created_at: now,
        updated_at: now,
        completed_at: null,
      });
      res.status(201).json(rec);
      return;
    }

    if (!rawUrl) {
      res.status(400).json({ detail: "Either url or report_id is required." });
      return;
    }

    const urlCheck = await validateNavigationUrl(rawUrl, {
      blockPrivateNetworks: settings.block_private_networks,
      appPort: PORT,
      allowLocalDemo: false,
    });
    if (!urlCheck.allowed || !urlCheck.normalizedUrl) {
      res.status(400).json({ detail: urlCheck.reason || "Invalid or blocked download URL." });
      return;
    }

    let guessedName = requestedFilename;
    if (!guessedName) {
      try {
        const seg = decodeURIComponent(
          new URL(urlCheck.normalizedUrl).pathname.split("/").filter(Boolean).pop() || ""
        );
        guessedName = seg || "download";
      } catch {
        guessedName = "download";
      }
    }
    const safeName = sanitizeFilename(guessedName);
    const now = store.utcNowIso();
    const rec = store.createDownloadRecord({
      id: crypto.randomUUID(),
      owner_id: ownerId,
      task_id: typeof req.body?.task_id === "string" ? req.body.task_id : null,
      report_id: null,
      source_url: urlCheck.normalizedUrl,
      filename: safeName,
      safe_filename: safeName,
      mime_type: "application/octet-stream",
      file_category: detectFileCategory(safeName, "application/octet-stream"),
      size_bytes: 0,
      bytes_downloaded: 0,
      progress: 0,
      status: requireApproval ? "pending_approval" : "downloading",
      approval_id: null,
      duplicate_policy: duplicatePolicy,
      destination_folder: destinationFolder,
      local_path: null,
      stored_path: null,
      sha256: null,
      error_message: null,
      created_at: now,
      updated_at: now,
      completed_at: null,
    });

    if (!requireApproval) {
      void downloadUrlToStaging(rec.id, {
        blockPrivateNetworks: settings.block_private_networks,
        appPort: PORT,
      });
    }
    res.status(201).json(rec);
  });

  app.post("/api/downloads/:id/approve", requireAuth, async (req: AuthenticatedRequest, res) => {
    const rec = store.getDownloadRecord(paramStr(req.params.id));
    if (!rec) {
      res.status(404).json({ detail: "Download record not found." });
      return;
    }
    if (rec.owner_id !== req.user!.id) {
      res.status(403).json({ detail: "Access denied." });
      return;
    }
    const decision = String(req.body?.decision || "").toLowerCase();
    if (decision !== "approve" && decision !== "reject") {
      res.status(400).json({ detail: "decision must be 'approve' or 'reject'." });
      return;
    }
    const destinationFolder = req.body?.destination_folder
      ? sanitizeDestinationFolder(req.body.destination_folder)
      : rec.destination_folder;
    const duplicatePolicy = req.body?.duplicate_policy
      ? normalizeDuplicatePolicy(req.body.duplicate_policy)
      : rec.duplicate_policy;
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : null;

    if (rec.approval_id) {
      store.updateApproval(rec.approval_id, {
        status: decision === "approve" ? "approved" : "rejected",
        reason,
        decided_at: store.utcNowIso(),
      });
    }

    if (decision === "reject") {
      const updated = store.updateDownloadRecord(rec.id, {
        status: "rejected",
        error_message: reason || "Download rejected by user.",
        destination_folder: destinationFolder,
        duplicate_policy: duplicatePolicy,
      });
      res.json(updated);
      return;
    }

    // Already staged (report or Playwright captured file)
    if (rec.report_id || rec.stored_path) {
      const updated = store.updateDownloadRecord(rec.id, {
        status: "ready",
        progress: 100,
        destination_folder: destinationFolder,
        duplicate_policy: duplicatePolicy,
        error_message: null,
      });
      res.json(updated);
      return;
    }

    const settings = store.getUserSettings(req.user!.id);
    const updated = store.updateDownloadRecord(rec.id, {
      status: "downloading",
      destination_folder: destinationFolder,
      duplicate_policy: duplicatePolicy,
      error_message: null,
    });
    void downloadUrlToStaging(rec.id, {
      blockPrivateNetworks: settings.block_private_networks,
      appPort: PORT,
    });
    res.json(updated);
  });

  app.post("/api/downloads/:id/retry", requireAuth, async (req: AuthenticatedRequest, res) => {
    const rec = store.getDownloadRecord(paramStr(req.params.id));
    if (!rec) {
      res.status(404).json({ detail: "Download record not found." });
      return;
    }
    if (rec.owner_id !== req.user!.id) {
      res.status(403).json({ detail: "Access denied." });
      return;
    }
    if (!rec.source_url) {
      res.status(400).json({ detail: "This download cannot be retried from a source URL." });
      return;
    }
    const settings = store.getUserSettings(req.user!.id);
    const updated = store.updateDownloadRecord(rec.id, {
      status: "downloading",
      progress: 0,
      bytes_downloaded: 0,
      error_message: null,
    });
    void downloadUrlToStaging(rec.id, {
      blockPrivateNetworks: settings.block_private_networks,
      appPort: PORT,
    });
    res.json(updated);
  });

  app.post("/api/downloads/:id/status", requireAuth, (req: AuthenticatedRequest, res) => {
    const rec = store.getDownloadRecord(paramStr(req.params.id));
    if (!rec) {
      res.status(404).json({ detail: "Download record not found." });
      return;
    }
    if (rec.owner_id !== req.user!.id) {
      res.status(403).json({ detail: "Access denied." });
      return;
    }
    const allowed = new Set(["transferring", "completed", "skipped", "failed", "ready"]);
    const nextStatus = String(req.body?.status || "").toLowerCase();
    if (!allowed.has(nextStatus)) {
      res.status(400).json({ detail: "Unsupported transfer status." });
      return;
    }
    const patch: Parameters<typeof store.updateDownloadRecord>[1] = {
      status: nextStatus as typeof rec.status,
    };
    if (typeof req.body?.local_path === "string") {
      patch.local_path = req.body.local_path.slice(0, 512);
    }
    if (typeof req.body?.destination_folder === "string") {
      patch.destination_folder = sanitizeDestinationFolder(req.body.destination_folder);
    }
    if (typeof req.body?.duplicate_policy === "string") {
      patch.duplicate_policy = normalizeDuplicatePolicy(req.body.duplicate_policy);
    }
    if (typeof req.body?.filename === "string" && req.body.filename.trim()) {
      patch.filename = sanitizeFilename(req.body.filename.trim());
    }
    if (typeof req.body?.error_message === "string") {
      patch.error_message = req.body.error_message.slice(0, 500);
    }
    if (nextStatus === "completed" || nextStatus === "skipped") {
      patch.progress = 100;
      patch.completed_at = store.utcNowIso();
      if (nextStatus === "completed") patch.error_message = null;
    }
    const updated = store.updateDownloadRecord(rec.id, patch);
    res.json(updated);
  });

  app.get("/api/downloads/:id/file", requireAuth, async (req: AuthenticatedRequest, res) => {
    const rec = store.getDownloadRecord(paramStr(req.params.id));
    if (!rec) {
      res.status(404).json({ detail: "Download record not found." });
      return;
    }
    if (rec.owner_id !== req.user!.id) {
      res.status(403).json({ detail: "Access denied." });
      return;
    }
    if (rec.status === "pending_approval") {
      res.status(409).json({ detail: "Download must be approved before transferring." });
      return;
    }
    if (rec.status === "rejected") {
      res.status(409).json({ detail: "Download was rejected." });
      return;
    }

    const safeName = sanitizeFilename(rec.safe_filename || rec.filename);
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Zop-Filename", encodeURIComponent(safeName));
    if (rec.sha256) {
      res.setHeader("X-Zop-Sha256", rec.sha256);
    }
    res.setHeader("Access-Control-Expose-Headers", "X-Zop-Filename, X-Zop-Sha256, Content-Length");

    if (rec.report_id) {
      const report = store.getReportRecord(rec.report_id);
      if (!report || report.owner_id !== req.user!.id) {
        res.status(404).json({ detail: "Source report no longer exists." });
        return;
      }
      store.incrementReportDownload(report.id);
      const reportPath = path.join(store.REPORTS_DIR, path.basename(report.filename));
      if (isPathInsideDir(reportPath, store.REPORTS_DIR) && fs.existsSync(reportPath)) {
        res.setHeader("Content-Type", rec.mime_type);
        res.sendFile(reportPath);
        return;
      }
      try {
        const { buffer, mimeType } = await regenerateReportBuffer(report);
        const sha = crypto.createHash("sha256").update(buffer).digest("hex");
        store.updateDownloadRecord(rec.id, { size_bytes: buffer.byteLength, sha256: sha });
        res.setHeader("Content-Type", mimeType);
        res.setHeader("X-Zop-Sha256", sha);
        res.setHeader("Content-Length", String(buffer.byteLength));
        res.send(buffer);
      } catch (err) {
        res.status(500).json({
          detail: err instanceof Error ? err.message : "Failed to prepare report file.",
        });
      }
      return;
    }

    if (!rec.stored_path) {
      res.status(404).json({ detail: "Staged file is not ready yet." });
      return;
    }
    const stagedPath = resolveStagedFilePath(rec.stored_path);
    if (!stagedPath || !fs.existsSync(stagedPath)) {
      res.status(404).json({ detail: "Staged file is no longer available on the server. Click Retry." });
      return;
    }
    const stat = fs.statSync(stagedPath);
    res.setHeader("Content-Type", rec.mime_type || "application/octet-stream");
    res.setHeader("Content-Length", String(stat.size));
    res.sendFile(stagedPath);
  });

  app.delete("/api/downloads/:id", requireAuth, (req: AuthenticatedRequest, res) => {
    const deleted = store.deleteDownloadRecordForOwner(paramStr(req.params.id), req.user!.id);
    if (!deleted) {
      res.status(404).json({ detail: "Download record not found." });
      return;
    }
    deleteStagedFileIfPresent(deleted.stored_path);
    res.json({ ok: true });
  });

  // ---- Voice Intelligence (Tanglish-Aware Speech Pipeline) ----
  app.get("/api/voice/status", requireAuth, (req: AuthenticatedRequest, res) => {
    const custom = store.listVoiceVocabulary(req.user!.id);
    res.json({
      ...getVoiceEngineStatus(),
      builtin_vocabulary_count: BUILTIN_VOICE_VOCABULARY.length,
      custom_vocabulary_count: custom.length,
    });
  });

  app.get("/api/voice/vocabulary", requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({
      builtin: BUILTIN_VOICE_VOCABULARY,
      custom: store.listVoiceVocabulary(req.user!.id),
    });
  });

  app.post("/api/voice/vocabulary", requireAuth, (req: AuthenticatedRequest, res) => {
    const term = String(req.body?.term ?? "").trim();
    const category = String(req.body?.category ?? "custom").trim();
    const hints = typeof req.body?.hints === "string" ? req.body.hints.trim() : null;
    if (!term || term.length < 2) {
      res.status(400).json({ detail: "Vocabulary term must be at least 2 characters." });
      return;
    }
    const allowedCats = new Set(["tech", "website", "tanglish", "output", "action", "custom"]);
    const safeCat = allowedCats.has(category.toLowerCase()) ? category.toLowerCase() : "custom";
    const row = store.addVoiceVocabulary(req.user!.id, term, safeCat, hints);
    res.status(201).json(row);
  });

  app.delete("/api/voice/vocabulary/:id", requireAuth, (req: AuthenticatedRequest, res) => {
    const deleted = store.deleteVoiceVocabularyForOwner(paramStr(req.params.id), req.user!.id);
    if (!deleted) {
      res.status(404).json({ detail: "Vocabulary term not found." });
      return;
    }
    res.json({ ok: true });
  });

  app.post(
    "/api/voice/transcribe",
    requireAuth,
    express.raw({
      type: ["audio/*", "video/webm", "application/octet-stream"],
      limit: MAX_AUDIO_BYTES,
    }),
    async (req: AuthenticatedRequest, res) => {
      const ownerId = req.user!.id;
      const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (bodyBuf.length === 0) {
        res.status(400).json({ detail: "No audio bytes received." });
        return;
      }

      const rawMime =
        String(req.headers["x-voice-mime"] || req.headers["content-type"] || "audio/webm").trim();
      const rawDuration = Number(req.headers["x-voice-duration-ms"] || 0);
      const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : null;
      const mode =
        String(req.headers["x-voice-mode"] || "task").toLowerCase() === "additional_instruction"
          ? "additional_instruction"
          : "task";
      const retainRecording = String(req.headers["x-voice-retain"] || "").toLowerCase() === "true";
      const skipIntent = String(req.headers["x-voice-skip-intent"] || "").toLowerCase() === "true";
      const forcePass2 = String(req.headers["x-voice-force-pass2"] || "").toLowerCase() === "true";
      let activeTaskContext: string | null = null;
      const rawTaskId = typeof req.headers["x-voice-task-id"] === "string" ? req.headers["x-voice-task-id"].trim() : "";
      if (rawTaskId) {
        const t = store.getTask(rawTaskId);
        if (t && t.owner_id === ownerId) {
          activeTaskContext = t.instruction;
        }
      }

      const ac = new AbortController();
      req.on("aborted", () => ac.abort());
      res.on("close", () => {
        if (!res.writableEnded) ac.abort();
      });

      try {
        const customTerms = store.listVoiceVocabulary(ownerId);
        const result = await transcribeAndVerifyAudio({
          audioBuffer: bodyBuf,
          rawMimeType: rawMime,
          durationMs,
          mode,
          activeTaskContext,
          customTerms,
          forcePass2,
          skipIntent,
          retainRecording,
          signal: ac.signal,
        });

        let recordingId: string | null = null;
        if (result.retainedStoredName) {
          recordingId = crypto.randomUUID();
          store.saveVoiceRecordingRecord({
            id: recordingId,
            owner_id: ownerId,
            task_id: rawTaskId || null,
            stored_name: result.retainedStoredName,
            mime_type: result.mime_type,
            size_bytes: result.size_bytes,
            duration_ms: result.duration_ms,
            pass1_transcript: result.pass1_transcript,
            corrected_transcript: result.corrected_transcript,
            detected_language: result.detected_language,
          });
        }

        const { retainedStoredName: _omit, ...publicPayload } = result;
        res.json({ ...publicPayload, recording_id: recordingId });
      } catch (err) {
        if (ac.signal.aborted) {
          return;
        }
        const status =
          typeof (err as { status?: number })?.status === "number" &&
          (err as { status?: number }).status! >= 400
            ? (err as { status?: number }).status!
            : 500;
        res.status(status).json({
          detail: err instanceof Error ? err.message : "Voice transcription failed.",
          code: (err as { code?: string })?.code || "voice_error",
        });
      }
    }
  );

  app.post("/api/voice/interpret", requireAuth, async (req: AuthenticatedRequest, res) => {
    const ownerId = req.user!.id;
    const transcript = String(req.body?.transcript ?? "").trim();
    if (!transcript) {
      res.status(400).json({ detail: "transcript is required." });
      return;
    }
    const mode =
      String(req.body?.mode || "task").toLowerCase() === "additional_instruction"
        ? "additional_instruction"
        : "task";
    let activeTaskContext: string | null = null;
    if (typeof req.body?.task_id === "string" && req.body.task_id.trim()) {
      const t = store.getTask(req.body.task_id.trim());
      if (t && t.owner_id === ownerId) {
        activeTaskContext = t.instruction;
      }
    }
    try {
      const customTerms = store.listVoiceVocabulary(ownerId);
      const intent = await interpretVoiceIntent({
        transcript: transcript.slice(0, 4000),
        originalTranscript:
          typeof req.body?.original_transcript === "string"
            ? req.body.original_transcript.slice(0, 4000)
            : undefined,
        mode,
        activeTaskContext,
        customTerms,
      });
      res.json(intent);
    } catch (err) {
      res.status(500).json({
        detail: err instanceof Error ? err.message : "Intent interpretation failed.",
      });
    }
  });

  app.delete("/api/voice/recordings/:id", requireAuth, (req: AuthenticatedRequest, res) => {
    const deleted = store.deleteVoiceRecordingForOwner(paramStr(req.params.id), req.user!.id);
    if (!deleted) {
      res.status(404).json({ detail: "Recording not found." });
      return;
    }
    deleteRetainedAudioIfPresent(deleted.stored_name);
    res.json({ ok: true });
  });

  // ---- Browser Sessions ----
  app.get("/api/sessions", requireAuth, async (req: AuthenticatedRequest, res) => {
    const sessions = await listBrowserSessionsForOwner(req.user!.id);
    res.json(sessions);
  });

  app.get(
    "/api/sessions/:sessionId/screenshot",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const session = getBrowserSession(paramStr(req.params.sessionId));
      if (!session) {
        res.status(404).json({ detail: "Browser session not found." });
        return;
      }
      if (session.ownerId !== req.user!.id) {
        res.status(403).json({ detail: "Access denied." });
        return;
      }
      try {
        const png = await captureLivePreviewBuffer(session);
        res.setHeader("Content-Type", "image/png");
        res.setHeader("Cache-Control", "no-store");
        res.send(png);
      } catch (err) {
        res.status(500).json({
          detail: err instanceof Error ? err.message : "Failed to capture live screenshot.",
        });
      }
    }
  );

  app.post(
    "/api/sessions/:sessionId/action",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const session = getBrowserSession(paramStr(req.params.sessionId));
      if (!session) {
        res.status(404).json({ detail: "Browser session not found." });
        return;
      }
      if (session.ownerId !== req.user!.id) {
        res.status(403).json({ detail: "Access denied." });
        return;
      }
      const allowedTypes = new Set([
        "click_xy",
        "type",
        "press",
        "goto",
        "scroll",
        "back",
        "reload",
      ]);
      const actionType = String(req.body?.type ?? "");
      if (!allowedTypes.has(actionType)) {
        res.status(400).json({ detail: "Unsupported manual action type." });
        return;
      }
      try {
        const result = await executeManualAction(session, {
          type: actionType as "click_xy" | "type" | "press" | "goto" | "scroll" | "back" | "reload",
          x: typeof req.body?.x === "number" ? req.body.x : undefined,
          y: typeof req.body?.y === "number" ? req.body.y : undefined,
          text: typeof req.body?.text === "string" ? req.body.text : undefined,
          key: typeof req.body?.key === "string" ? req.body.key : undefined,
          url: typeof req.body?.url === "string" ? req.body.url : undefined,
          deltaY: typeof req.body?.deltaY === "number" ? req.body.deltaY : undefined,
        });
        if (session.taskId) {
          store.updateTask(session.taskId, { current_url: result.url });
        }
        res.json({ ok: true, ...result });
      } catch (err) {
        res.status(400).json({
          detail: err instanceof Error ? err.message : "Manual browser action failed.",
        });
      }
    }
  );

  app.post(
    "/api/sessions/:sessionId/terminate",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const session = getBrowserSession(paramStr(req.params.sessionId));
      if (!session) {
        res.status(404).json({ detail: "Browser session not found." });
        return;
      }
      if (session.ownerId !== req.user!.id) {
        res.status(403).json({ detail: "Access denied." });
        return;
      }
      const taskId = session.taskId;
      if (taskId) {
        const rt = taskRuntimes.get(taskId);
        if (rt) {
          rt.control.cancelled = true;
          rt.control.paused = false;
          rt.control.manualTakeover = false;
          rt.control.awaitingDecision = false;
          wakeResumeWaiters(rt.control);
          if (rt.control.pendingDecisionResolver) {
            const resolver = rt.control.pendingDecisionResolver;
            rt.control.pendingDecisionResolver = null;
            resolver("finish_with_current");
          }
          resolvePendingApproval(taskId, {
            decision: "reject",
            reason: "Browser session terminated by operator.",
          });
        }
        const existingTask = store.getTask(taskId);
        if (existingTask && !TERMINAL_TASK_STATUSES.has(existingTask.status)) {
          const updated = store.updateTask(
            taskId,
            {
              status: "cancelled",
              session_id: null,
              manual_takeover: false,
              pending_decision: null,
              completed_at: store.utcNowIso(),
            },
            true
          );
          store.appendTaskLog(taskId, "Browser session terminated by operator.");
          broadcast(taskId, { type: "task_cancelled", task: updated });
        } else {
          store.updateTask(
            taskId,
            { session_id: null, manual_takeover: false, pending_decision: null },
            true
          );
        }
      }
      const result = await closeBrowserSession(session.id, "closed");
      res.json({ ok: true, disconnected_only: result.disconnectedOnly });
    }
  );

  // ---- Persistent Local Browser Lifecycle Controls ----
  app.get("/api/browser/status", requireAuth, async (req: AuthenticatedRequest, res) => {
    const cfg = getRuntimeConfig();
    const persistent = getPersistentSessionForOwner(req.user!.id);
    const sessions = await listBrowserSessionsForOwner(req.user!.id);
    const persistentInfo = persistent
      ? sessions.find((s) => s.id === persistent.id) || null
      : null;
    res.json({
      execution_mode: cfg.executionMode,
      browser_runtime: cfg.browserRuntime,
      persistent_enabled: cfg.persistentBrowser,
      cdp_enabled: cfg.browserCdpEnabled,
      cdp_url: cfg.executionMode === "local" ? cfg.browserCdpUrl : null,
      profile_dir: cfg.executionMode === "local" && cfg.persistentBrowser ? cfg.browserProfileDir : null,
      persistent_session: persistentInfo,
    });
  });

  app.get("/api/browser/diagnostics", requireAuth, async (_req: AuthenticatedRequest, res) => {
    try {
      const report = await getBrowserDiagnosticsReport();
      res.json(report);
    } catch (err) {
      res.status(500).json({
        detail: err instanceof Error ? err.message : "Failed to collect browser diagnostics.",
      });
    }
  });

  app.post("/api/browser/edge/check", requireAuth, async (req: AuthenticatedRequest, res) => {
    const cfg = getRuntimeConfig();
    if (cfg.executionMode === "cloud") {
      res.json({
        execution_mode: "cloud",
        available: false,
        status: "cloud_mode_blocked",
        edge_installation: detectEdgeInstallation(),
        edge_cdp: {
          reachable: false,
          cdp_url: cfg.browserCdpUrl,
          browser: null,
          protocol_version: null,
          user_agent: null,
          ws_endpoint_available: false,
          error: "Personal Edge checks require Z-Operator Local Mode.",
          checked_at: new Date().toISOString(),
        },
        profiles: [],
        any_profile_locked: false,
        can_use_dedicated_fallback: false,
        message: "My Microsoft Edge is unavailable in Cloud Mode.",
      });
      return;
    }

    const cdpUrlOverride =
      typeof req.body?.cdp_url === "string" && req.body.cdp_url.trim()
        ? req.body.cdp_url.trim()
        : undefined;
    const edgeInstall = detectEdgeInstallation();
    const profileInfo = inspectEdgeProfiles();
    const cdpProbe = await probeEdgeCdpEndpoint(cdpUrlOverride || cfg.browserCdpUrl, 2_000);
    const route = await resolveBrowserRoute({
      requestedBrowserType: "my_edge",
      cdpUrlOverride,
      useDedicatedFallback: false,
    });
    res.json({
      execution_mode: cfg.executionMode,
      available: route.allowed,
      status: route.status,
      edge_installation: edgeInstall,
      edge_cdp: cdpProbe,
      profiles: profileInfo.profiles,
      any_profile_locked: profileInfo.any_locked,
      can_use_dedicated_fallback: route.can_use_dedicated_fallback,
      message: route.message,
      recovery_instructions: route.recovery_instructions,
    });
  });

  app.post(
    "/api/sessions/:sessionId/keep-open",
    requireAuth,
    (req: AuthenticatedRequest, res) => {
      const session = getBrowserSession(paramStr(req.params.sessionId));
      if (!session) {
        res.status(404).json({ detail: "Browser session not found." });
        return;
      }
      if (session.ownerId !== req.user!.id) {
        res.status(403).json({ detail: "Access denied." });
        return;
      }
      if (!session.persistent) {
        res.status(400).json({ detail: "Keep Browser Open applies only to persistent local sessions." });
        return;
      }
      const nextValue = Boolean(req.body?.keep_browser_open);
      const updated = setKeepBrowserOpen(session.id, nextValue);
      res.json({
        ok: true,
        session_id: session.id,
        keep_browser_open: updated?.keepBrowserOpen ?? nextValue,
      });
    }
  );

  app.post(
    "/api/sessions/:sessionId/close",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const session = getBrowserSession(paramStr(req.params.sessionId));
      if (!session) {
        res.status(404).json({ detail: "Browser session not found." });
        return;
      }
      if (session.ownerId !== req.user!.id) {
        res.status(403).json({ detail: "Access denied." });
        return;
      }
      if (session.activeTaskId && req.body?.force !== true) {
        res.status(409).json({
          detail: `Browser is currently locked by running task ${session.activeTaskId.slice(0, 8)}. Cancel the task first or pass force=true.`,
        });
        return;
      }
      if (session.activeTaskId) {
        const rt = taskRuntimes.get(session.activeTaskId);
        if (rt) {
          rt.control.cancelled = true;
          wakeResumeWaiters(rt.control);
          resolvePendingApproval(session.activeTaskId, {
            decision: "reject",
            reason: "Browser closed explicitly by operator.",
          });
        }
      }
      const result = await closeBrowserSession(session.id, "closed");
      res.json({
        ok: true,
        closed: result.closed,
        disconnected_only: result.disconnectedOnly,
        message: result.disconnectedOnly
          ? "Disconnected from external Edge instance without closing your browser."
          : "Browser closed cleanly.",
      });
    }
  );

  app.post(
    "/api/sessions/reconnect",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const cfg = getRuntimeConfig();
      if (cfg.executionMode !== "local") {
        res.status(400).json({ detail: "Browser reconnection is only available in LOCAL execution mode." });
        return;
      }
      try {
        const useCdp = Boolean(req.body?.use_cdp);
        const userConsent = req.body?.user_consent === true;
        const cdpUrl = typeof req.body?.cdp_url === "string" ? req.body.cdp_url.trim() : undefined;
        const session = await reconnectPersistentBrowser({
          ownerId: req.user!.id,
          useCdp,
          cdpUrl,
          userConsent,
          force: req.body?.force === true,
          appPort: PORT,
        });
        const sessions = await listBrowserSessionsForOwner(req.user!.id);
        const info = sessions.find((s) => s.id === session.id) || null;
        res.json({ ok: true, session: info });
      } catch (err) {
        const status = err instanceof BrowserLockError ? 409 : 400;
        res.status(status).json({
          detail: err instanceof Error ? err.message : "Failed to reconnect persistent browser.",
        });
      }
    }
  );

  app.post(
    "/api/sessions/connect-cdp",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const cfg = getRuntimeConfig();
      if (cfg.executionMode !== "local") {
        res.status(400).json({ detail: "External Edge CDP connection is only available in LOCAL execution mode." });
        return;
      }
      if (req.body?.user_consent !== true) {
        res.status(400).json({
          detail: "Explicit user consent is required to connect to a running Edge instance over loopback CDP.",
        });
        return;
      }
      try {
        const cdpUrl = typeof req.body?.cdp_url === "string" ? req.body.cdp_url.trim() : undefined;
        const session = await connectExternalEdgeCdp({
          ownerId: req.user!.id,
          cdpUrl,
          userConsent: true,
          appPort: PORT,
          force: req.body?.force === true,
        });
        const sessions = await listBrowserSessionsForOwner(req.user!.id);
        const info = sessions.find((s) => s.id === session.id) || null;
        res.json({ ok: true, session: info });
      } catch (err) {
        const status = err instanceof BrowserLockError ? 409 : 400;
        res.status(status).json({
          detail: err instanceof Error ? err.message : "Failed to connect to running Edge via CDP.",
        });
      }
    }
  );

  app.post(
    "/api/sessions/:sessionId/switch-tab",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const sessionId = Array.isArray(req.params.sessionId)
        ? req.params.sessionId[0]
        : req.params.sessionId;
      const session = getBrowserSession(sessionId);
      if (!session || session.ownerId !== req.user!.id) {
        res.status(404).json({ detail: "Browser session not found." });
        return;
      }
      try {
        const pageId = typeof req.body?.page_id === "string" ? req.body.page_id.trim() : "";
        const result = pageId
          ? await switchTabByPageId(session, pageId)
          : await switchTab(session, Number(req.body?.tab_index ?? 0));
        res.json({ ok: true, tab: result });
      } catch (err) {
        res.status(400).json({
          detail: err instanceof Error ? err.message : "Failed to switch browser tab.",
        });
      }
    }
  );

  // ---- Legitimate System-Browser Google OAuth (PKCE, loopback callback) ----
  app.get("/api/google-oauth/status", requireAuth, (req: AuthenticatedRequest, res) => {
    res.json(getGoogleOAuthStatus(req.user!.id));
  });

  app.post("/api/google-oauth/start", requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const scopes = Array.isArray(req.body?.scopes)
        ? req.body.scopes.map((s: unknown) => String(s))
        : undefined;
      const bearer = extractBearerToken(req);
      const request = createSystemBrowserOAuthRequest({
        ownerId: req.user!.id,
        scopes,
        sessionBindingHash: hashSessionBinding(bearer),
      });
      const openSystem = req.body?.open_in_system_browser !== false;
      const launch = openSystem
        ? openUrlInSystemBrowser(request.authorizationUrl)
        : { launched: false, reason: "manual" };
      res.json({
        ok: true,
        authorization_url: request.authorizationUrl,
        redirect_uri: request.redirectUri,
        scopes: request.scopes,
        expires_at: request.expiresAt,
        opened_in_system_browser: launch.launched,
        launch_note: launch.reason ?? null,
      });
    } catch (err) {
      res.status(400).json({
        detail: redactGoogleSecrets(err instanceof Error ? err.message : "Could not start Google OAuth flow."),
      });
    }
  });

  app.get("/api/google-oauth/verify", requireAuth, async (req: AuthenticatedRequest, res) => {
    const requiredScopes =
      typeof req.query.scopes === "string"
        ? req.query.scopes.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
    const verification = await verifyGoogleOAuthConnection(req.user!.id, { requiredScopes });
    res.json({ ok: verification.state === "connected", ...verification });
  });

  const handleGoogleOAuthCallback = async (req: express.Request, res: express.Response) => {
    const errParam = typeof req.query.error === "string" ? req.query.error : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    if (errParam) {
      res
        .status(400)
        .type("html")
        .send(
          `<!doctype html><html><body style="font-family:system-ui;padding:32px"><h2>Google Sign-In Cancelled or Denied</h2><p>${escapeHtmlText(redactGoogleSecrets(errParam))}</p><p>You may close this tab and return to Z-Operator.</p></body></html>`
        );
      return;
    }
    try {
      const result = await exchangeGoogleOAuthCode({ code, state });
      // Notify any live WebSocket listeners owned by this user so the UI refreshes immediately
      for (const [tid, rt] of taskRuntimes.entries()) {
        if (rt.ownerId === result.ownerId) {
          broadcast(tid, { type: "google_oauth_updated", status: result.status });
        }
      }
      res
        .status(200)
        .type("html")
        .send(
          `<!doctype html><html><body style="font-family:system-ui;padding:32px"><h2>Google Workspace Connected</h2><p>Connected${result.status.email ? ` as ${escapeHtmlText(result.status.email)}` : ""} with minimum requested scopes. Tokens are stored encrypted on your local device.</p><p>You may close this tab and return to Z-Operator.</p></body></html>`
        );
    } catch (err) {
      const msg = redactGoogleSecrets(err instanceof Error ? err.message : "OAuth callback failed.");
      res
        .status(400)
        .type("html")
        .send(
          `<!doctype html><html><body style="font-family:system-ui;padding:32px"><h2>Google Sign-In Error</h2><p>${escapeHtmlText(msg)}</p><p>Please close this tab and retry from Z-Operator.</p></body></html>`
        );
    }
  };
  app.get("/api/google-oauth/callback", handleGoogleOAuthCallback);
  app.get("/api/google-oauth/callback/", handleGoogleOAuthCallback);

  app.post("/api/google-oauth/refresh", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      await refreshGoogleAccessToken(req.user!.id);
      res.json({ ok: true, status: getGoogleOAuthStatus(req.user!.id) });
    } catch (err) {
      res.status(400).json({
        detail: redactGoogleSecrets(err instanceof Error ? err.message : "Failed to refresh Google OAuth token."),
      });
    }
  });

  app.post("/api/google-oauth/revoke", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      await revokeGoogleOAuth(req.user!.id);
      res.json({ ok: true, status: getGoogleOAuthStatus(req.user!.id) });
    } catch (err) {
      res.status(400).json({
        detail: redactGoogleSecrets(err instanceof Error ? err.message : "Failed to revoke Google OAuth connection."),
      });
    }
  });

  app.post(
    "/api/google-oauth/open-manual-browser",
    requireAuth,
    (req: AuthenticatedRequest, res) => {
      const url = typeof req.body?.url === "string" ? req.body.url.trim() : "https://accounts.google.com";
      const result = openUrlInSystemBrowser(url);
      if (!result.launched) {
        res.status(400).json({
          ok: false,
          detail: result.reason || "Unable to open URL in your system browser.",
        });
        return;
      }
      res.json({ ok: true, launched: true, url });
    }
  );

  // ---- Official Google Workspace API Read Endpoints ----
  const handleGoogleApiError = (res: express.Response, err: unknown) => {
    if (err instanceof GoogleApiError) {
      const status =
        err.code === "not_connected" || err.code === "auth_expired"
          ? 401
          : err.code === "insufficient_permissions"
            ? 403
            : err.code === "not_found"
              ? 404
              : err.code === "rate_limited"
                ? 429
                : err.code === "invalid_input" || err.code === "config_missing"
                  ? 400
                  : 502;
      res.status(status).json({
        detail: err.message,
        code: err.code,
        service: err.service,
        required_scopes: err.requiredScopes,
      });
      return;
    }
    res.status(500).json({
      detail: redactGoogleSecrets(err instanceof Error ? err.message : "Google API request failed."),
    });
  };

  app.get("/api/google-apis/status", requireAuth, (req: AuthenticatedRequest, res) => {
    const status = getGoogleOAuthStatus(req.user!.id);
    res.json({
      connection_state: status.connection_state,
      connected: status.connected,
      email: status.email,
      services: status.services,
    });
  });

  app.get("/api/google-apis/gmail/search", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const data = await gmailSearchMessages({
        ownerId: req.user!.id,
        query: typeof req.query.q === "string" ? req.query.q : undefined,
        maxResults: typeof req.query.max === "string" ? Number(req.query.max) : undefined,
      });
      res.json(data);
    } catch (err) {
      handleGoogleApiError(res, err);
    }
  });

  app.get("/api/google-apis/gmail/messages/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const data = await gmailReadMessage({
        ownerId: req.user!.id,
        messageId: paramStr(req.params.id),
      });
      res.json(data);
    } catch (err) {
      handleGoogleApiError(res, err);
    }
  });

  app.get("/api/google-apis/drive/search", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const data = await driveSearchFiles({
        ownerId: req.user!.id,
        query: typeof req.query.q === "string" ? req.query.q : undefined,
        mimeType: typeof req.query.mimeType === "string" ? req.query.mimeType : undefined,
        maxResults: typeof req.query.max === "string" ? Number(req.query.max) : undefined,
      });
      res.json(data);
    } catch (err) {
      handleGoogleApiError(res, err);
    }
  });

  app.get("/api/google-apis/drive/files/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const data = await driveReadSupportedFile({
        ownerId: req.user!.id,
        fileId: paramStr(req.params.id),
      });
      res.json(data);
    } catch (err) {
      handleGoogleApiError(res, err);
    }
  });

  app.get("/api/google-apis/docs/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const data = await docsReadDocument({
        ownerId: req.user!.id,
        documentId: paramStr(req.params.id),
      });
      res.json(data);
    } catch (err) {
      handleGoogleApiError(res, err);
    }
  });

  app.get("/api/google-apis/sheets/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const spreadsheetId = paramStr(req.params.id);
      if (req.query.meta_only === "1") {
        const meta = await sheetsGetSpreadsheetMetadata({ ownerId: req.user!.id, spreadsheetId });
        res.json(meta);
        return;
      }
      const data = await sheetsReadValues({
        ownerId: req.user!.id,
        spreadsheetId,
        range: typeof req.query.range === "string" ? req.query.range : undefined,
      });
      res.json(data);
    } catch (err) {
      handleGoogleApiError(res, err);
    }
  });

  app.get("/api/google-apis/calendar/events", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const data = await calendarListEvents({
        ownerId: req.user!.id,
        calendarId: typeof req.query.calendarId === "string" ? req.query.calendarId : undefined,
        query: typeof req.query.q === "string" ? req.query.q : undefined,
        timeMin: typeof req.query.timeMin === "string" ? req.query.timeMin : undefined,
        timeMax: typeof req.query.timeMax === "string" ? req.query.timeMax : undefined,
        maxResults: typeof req.query.max === "string" ? Number(req.query.max) : undefined,
      });
      res.json(data);
    } catch (err) {
      handleGoogleApiError(res, err);
    }
  });

  // ---- Third-Party Google SSO Manual Handoff Status (strictly separate from Workspace OAuth) ----
  app.get("/api/auth-handoff/status", requireAuth, async (req: AuthenticatedRequest, res) => {
    const cfg = getRuntimeConfig();
    const sessions = await listBrowserSessionsForOwner(req.user!.id);
    const persistent = sessions.find((s) => s.persistent || s.ownership === "external_cdp") || null;
    const ownerTasks = store.listTasksForOwner(req.user!.id);
    const activeHandoffs = ownerTasks
      .filter(
        (t) =>
          !TERMINAL_TASK_STATUSES.has(t.status) &&
          (t.auth_handoff ||
            t.pending_intervention?.obstacle_kind === "third_party_google_sso" ||
            t.pending_intervention?.obstacle_kind === "google_oauth_handoff")
      )
      .map((t) => ({
        task_id: t.id,
        short_title: t.short_title || t.instruction.slice(0, 72),
        task_status: t.status,
        manual_takeover: t.manual_takeover,
        current_url: t.current_url,
        obstacle_kind: t.pending_intervention?.obstacle_kind ?? null,
        auth_handoff: t.auth_handoff
          ? {
              kind: t.auth_handoff.kind,
              status: t.auth_handoff.status,
              originating_host: t.auth_handoff.originating_host,
              originating_url: t.auth_handoff.originating_url,
              service_name: t.auth_handoff.service_name,
              reason: t.auth_handoff.reason,
              verification_evidence: t.auth_handoff.verification_evidence,
              updated_at: t.auth_handoff.updated_at,
            }
          : null,
      }));

    res.json({
      execution_mode: cfg.executionMode,
      local_edge_cdp_enabled: cfg.browserCdpEnabled,
      local_edge_cdp_url: cfg.browserCdpEnabled ? cfg.browserCdpUrl : null,
      persistent_browser_connected: Boolean(persistent && persistent.status !== "closed"),
      persistent_browser_status: persistent?.status ?? "disconnected",
      persistent_browser_ownership: persistent?.ownership ?? null,
      active_handoffs: activeHandoffs,
    });
  });

  // ---- Integrations ----
  app.get("/api/integrations", requireAuth, (req: AuthenticatedRequest, res) => {
    res.json(store.listIntegrationsForOwner(req.user!.id));
  });

  app.post("/api/integrations", requireAuth, async (req: AuthenticatedRequest, res) => {
    const ownerId = req.user!.id;
    const name = String(req.body?.name ?? "").trim();
    const baseUrl = String(req.body?.base_url ?? "").trim();
    const description = String(req.body?.description ?? "").trim();
    const authType = String(req.body?.auth_type ?? "none");
    const authNotes = String(req.body?.auth_notes ?? "").trim();
    if (!name || !baseUrl) {
      res.status(400).json({ detail: "name and base_url are required." });
      return;
    }
    const settings = store.getUserSettings(ownerId);
    const check = await validateNavigationUrl(baseUrl, {
      appPort: PORT,
      blockPrivateNetworks: settings.block_private_networks,
    });
    if (!check.allowed) {
      res.status(400).json({ detail: `Invalid integration URL: ${check.reason}` });
      return;
    }
    const validAuthTypes = new Set(["none", "form_login", "header_token", "manual_session"]);
    const config: IntegrationConfig = {
      id: crypto.randomUUID(),
      owner_id: ownerId,
      name: name.slice(0, 80),
      base_url: check.normalizedUrl || baseUrl,
      description: description.slice(0, 300),
      auth_type: (validAuthTypes.has(authType) ? authType : "none") as IntegrationConfig["auth_type"],
      auth_notes: authNotes.slice(0, 300),
      status: "configured",
      last_checked_at: null,
      created_at: store.utcNowIso(),
    };
    res.status(201).json(store.saveIntegration(config));
  });

  app.put("/api/integrations/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    const existing = store.getIntegration(paramStr(req.params.id));
    if (!existing) {
      res.status(404).json({ detail: "Integration not found." });
      return;
    }
    if (existing.owner_id !== req.user!.id) {
      res.status(403).json({ detail: "Access denied." });
      return;
    }
    const nextUrl =
      typeof req.body?.base_url === "string" ? req.body.base_url.trim() : existing.base_url;
    const settings = store.getUserSettings(req.user!.id);
    const check = await validateNavigationUrl(nextUrl, {
      appPort: PORT,
      blockPrivateNetworks: settings.block_private_networks,
    });
    if (!check.allowed) {
      res.status(400).json({ detail: `Invalid integration URL: ${check.reason}` });
      return;
    }
    const validAuthTypes = new Set(["none", "form_login", "header_token", "manual_session"]);
    const nextAuthType = String(req.body?.auth_type ?? existing.auth_type);
    const updated: IntegrationConfig = {
      ...existing,
      name:
        typeof req.body?.name === "string" && req.body.name.trim()
          ? req.body.name.trim().slice(0, 80)
          : existing.name,
      base_url: check.normalizedUrl || nextUrl,
      description:
        typeof req.body?.description === "string"
          ? req.body.description.trim().slice(0, 300)
          : existing.description,
      auth_type: (validAuthTypes.has(nextAuthType)
        ? nextAuthType
        : existing.auth_type) as IntegrationConfig["auth_type"],
      auth_notes:
        typeof req.body?.auth_notes === "string"
          ? req.body.auth_notes.trim().slice(0, 300)
          : existing.auth_notes,
    };
    res.json(store.saveIntegration(updated));
  });

  app.delete("/api/integrations/:id", requireAuth, (req: AuthenticatedRequest, res) => {
    const existing = store.getIntegration(paramStr(req.params.id));
    if (!existing) {
      res.status(404).json({ detail: "Integration not found." });
      return;
    }
    if (existing.owner_id !== req.user!.id) {
      res.status(403).json({ detail: "Access denied." });
      return;
    }
    store.deleteIntegrationForOwner(existing.id, req.user!.id);
    res.json({ ok: true });
  });

  app.post(
    "/api/integrations/:id/check",
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const existing = store.getIntegration(paramStr(req.params.id));
      if (!existing) {
        res.status(404).json({ detail: "Integration not found." });
        return;
      }
      if (existing.owner_id !== req.user!.id) {
        res.status(403).json({ detail: "Access denied." });
        return;
      }
      const settings = store.getUserSettings(req.user!.id);
      const check = await validateNavigationUrl(existing.base_url, {
        appPort: PORT,
        blockPrivateNetworks: settings.block_private_networks,
      });
      if (!check.allowed) {
        const updated = store.saveIntegration({
          ...existing,
          status: "unreachable",
          last_checked_at: store.utcNowIso(),
        });
        res.status(400).json({ detail: check.reason, integration: updated });
        return;
      }
      let reachable = false;
      let statusCode: number | null = null;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8_000);
      try {
        const resp = await fetch(check.normalizedUrl || existing.base_url, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
        });
        statusCode = resp.status;
        reachable = resp.status >= 200 && resp.status < 500;
      } catch {
        reachable = false;
      } finally {
        clearTimeout(timeout);
      }
      const updated = store.saveIntegration({
        ...existing,
        status: reachable ? "reachable" : "unreachable",
        last_checked_at: store.utcNowIso(),
      });
      res.json({ ok: reachable, status_code: statusCode, integration: updated });
    }
  );

  // ---- Universal Website Access Layer ----
  app.get("/api/access/capabilities", requireAuth, (_req, res) => {
    res.json(getAccessCapabilities());
  });

  app.post("/api/access/classify", requireAuth, async (req: AuthenticatedRequest, res) => {
    const rawUrl = String(req.body?.url || "").trim();
    const query = typeof req.body?.query === "string" ? req.body.query.trim().slice(0, 200) : undefined;
    if (!rawUrl) {
      res.status(400).json({ detail: "url is required." });
      return;
    }
    const settings = store.getUserSettings(req.user!.id);
    const decision = classifyAccessStrategy(rawUrl, {
      query,
      appPort: PORT,
      blockPrivateNetworks: settings.block_private_networks,
    });
    res.json(decision);
  });

  // ---- Settings ----
  app.get("/api/settings", requireAuth, (req: AuthenticatedRequest, res) => {
    const userSettings = store.getUserSettings(req.user!.id);
    const timeoutConfig = getTaskTimeoutDiagnostics();
    res.json({
      settings: {
        ...userSettings,
        task_timeout_ms: resolveEffectiveTaskTimeoutMs(userSettings),
      },
      storage: store.getStorageMeta(),
      model_config: getEnvModelDiagnostics(),
      task_timeout_config: timeoutConfig,
      gemini_configured: Boolean(
        (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim()
      ),
    });
  });

  app.put("/api/settings", requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const updated = store.updateUserSettings(req.user!.id, {
        model_name: req.body?.model_name,
        max_steps:
          typeof req.body?.max_steps === "number" ? req.body.max_steps : undefined,
        step_timeout_ms:
          typeof req.body?.step_timeout_ms === "number"
            ? req.body.step_timeout_ms
            : undefined,
        task_timeout_ms:
          typeof req.body?.task_timeout_ms === "number"
            ? req.body.task_timeout_ms
            : undefined,
        max_concurrent_sessions:
          typeof req.body?.max_concurrent_sessions === "number"
            ? req.body.max_concurrent_sessions
            : undefined,
        capture_screenshots:
          typeof req.body?.capture_screenshots === "boolean"
            ? req.body.capture_screenshots
            : undefined,
        block_private_networks:
          typeof req.body?.block_private_networks === "boolean"
            ? req.body.block_private_networks
            : undefined,
        require_approval_for_writes:
          typeof req.body?.require_approval_for_writes === "boolean"
            ? req.body.require_approval_for_writes
            : undefined,
        retention_days:
          typeof req.body?.retention_days === "number"
            ? req.body.retention_days
            : undefined,
      });
      res.json({
        settings: updated,
        storage: store.getStorageMeta(),
        model_config: getEnvModelDiagnostics(),
        task_timeout_config: getTaskTimeoutDiagnostics(),
      });
    } catch (err) {
      res.status(400).json({
        detail:
          err instanceof Error ? err.message : "Invalid settings configuration.",
      });
    }
  });

  app.post("/api/settings/purge-old", requireAuth, (req: AuthenticatedRequest, res) => {
    const settings = store.getUserSettings(req.user!.id);
    const days =
      typeof req.body?.retention_days === "number"
        ? Math.min(Math.max(Math.round(req.body.retention_days), 1), 365)
        : settings.retention_days;
    const removed = store.purgeOldTasks(req.user!.id, days);
    res.json({ ok: true, removed, retention_days: days });
  });

  const httpServer = http.createServer(app);

  // Authenticated WebSocket server multiplexed on port 3000
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const urlPath = (req.url || "").split("?")[0];
    const match = urlPath.match(/^\/ws\/tasks\/([^/]+)$/);
    if (!match) {
      return;
    }
    const taskId = decodeURIComponent(match[1]);
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, taskId);
    });
  });

  wss.on("connection", (ws: WebSocket, req: http.IncomingMessage, taskId: string) => {
    let authenticated = false;
    let attachedUserId: string | null = null;
    let attachedRuntime: TaskRuntime | null = null;
    const reqOriginUrl = `http://${req.headers.host || `${HOST}:${PORT}`}`;

    const authTimeout = setTimeout(() => {
      if (!authenticated && ws.readyState === WebSocket.OPEN) {
        ws.close(4001, "Authentication timeout");
      }
    }, 5_000);

    ws.on("message", (raw) => {
      if (!authenticated) {
        try {
          const msg = JSON.parse(String(raw)) as { type?: string; token?: string };
          if (msg.type !== "auth" || typeof msg.token !== "string") {
            ws.close(4001, "Expected auth handshake");
            return;
          }
          const user = resolveUserFromToken(msg.token);
          if (!user) {
            ws.close(4001, "Invalid token");
            return;
          }
          const task = store.getTask(taskId);
          if (!task || task.owner_id !== user.id) {
            ws.close(4003, "Forbidden");
            return;
          }
          authenticated = true;
          attachedUserId = user.id;
          clearTimeout(authTimeout);
          attachedRuntime = ensureRuntime(taskId, user.id);
          attachedRuntime.wsClients.add(ws);
          sendReplayState(ws, taskId);
        } catch {
          ws.close(4001, "Invalid handshake payload");
        }
        return;
      }

      // Post-authentication real-time instruction & state-sync channel
      void (async () => {
        try {
          const msg = JSON.parse(String(raw)) as {
            type?: string;
            text?: string;
            instruction?: string;
            client_request_id?: string;
            clientRequestId?: string;
          };
          if (msg.type === "sync_state") {
            sendReplayState(ws, taskId);
            return;
          }
          if (msg.type === "submit_instruction" && attachedUserId) {
            const task = store.getTask(taskId);
            if (!task || task.owner_id !== attachedUserId) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: "instruction_ack",
                    ok: false,
                    client_request_id: msg.client_request_id || msg.clientRequestId || null,
                    detail: "Task not found or access denied.",
                  })
                );
              }
              return;
            }
            const text =
              typeof msg.instruction === "string"
                ? msg.instruction
                : typeof msg.text === "string"
                  ? msg.text
                  : "";
            const clientRequestId =
              typeof msg.client_request_id === "string"
                ? msg.client_request_id
                : typeof msg.clientRequestId === "string"
                  ? msg.clientRequestId
                  : null;
            const result = await submitAdditionalInstructionForTask({
              task,
              ownerId: attachedUserId,
              text,
              clientRequestId,
              originUrl: reqOriginUrl,
            });
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: "instruction_ack",
                  client_request_id: clientRequestId,
                  status_code: result.httpStatus,
                  ...result.payload,
                })
              );
            }
          }
        } catch {
          // Ignore malformed post-auth frames safely
        }
      })();
    });

    const cleanup = () => {
      clearTimeout(authTimeout);
      if (attachedRuntime) {
        attachedRuntime.wsClients.delete(ws);
      }
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  // Ensure unknown API routes & server errors always return JSON (never raw HTML)
  app.use("/api", (_req, res) => {
    res.status(404).json({ detail: "API endpoint not found." });
  });
  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      if (req.path.startsWith("/api")) {
        const message = err instanceof Error ? err.message : "Unexpected server error.";
        console.error(`[API Error] ${req.method} ${req.path}:`, message);
        res.status(500).json({ detail: message });
        return;
      }
      next(err);
    }
  );

  // Frontend serving: Vite middleware in dev, static dist/ in production
  const isProd = process.env.NODE_ENV === "production";
  if (isProd && fs.existsSync(DIST_DIR)) {
    app.use(express.static(DIST_DIR));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(DIST_DIR, "index.html"));
    });
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        allowedHosts: true,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  let shuttingDown = false;
  const gracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopScreenshotSyncScheduler();
    void (async () => {
      try {
        await closeAllManagedBrowsersOnShutdown();
      } catch {
        // Ignore shutdown browser cleanup errors
      }
      try {
        store.flushStoreNow();
      } catch {
        // Ignore shutdown flush error
      }
      process.exit(0);
    })();
  };
  process.on("SIGINT", gracefulShutdown);
  process.on("SIGTERM", gracefulShutdown);
  process.on("unhandledRejection", (reason) => {
    console.error("[Z-Operator] Unhandled promise rejection:", reason);
  });

  httpServer.listen(PORT, HOST, () => {
    console.log(
      `Z-Operator listening on http://${HOST}:${PORT} [mode=${RUNTIME_CONFIG.executionMode}, browser=${RUNTIME_CONFIG.browserRuntime}]`
    );
  });
}

void startServer();
