import crypto from "node:crypto";
import { detectAccessRestriction } from "./accessLayer.ts";
import { isMediaPlaybackRequest } from "./playbackDiagnostics.ts";
import { isSearchResultsUrl } from "./researchUtils.ts";
import type {
  AdditionalInstructionItem,
  DownloadRecord,
  GoalCategory,
  InterventionAction,
  InterventionEvent,
  ObstacleKind,
  PendingIntervention,
  PlaybackDiagnosticsRecord,
  ReportFileRecord,
  ResearchMode,
  StepRecord,
  TaskRecord,
  TaskStatus,
  VerificationRecord,
} from "./types.ts";

export interface TrackedBrowserDownload {
  id: string;
  url: string;
  suggestedFilename: string;
  status: "in_progress" | "completed" | "failed";
  bytes: number;
  filePath: string | null;
  error: string | null;
  timestamp: string;
}

export interface BrowserDialogRecord {
  type: string;
  message: string;
  timestamp: string;
}

export interface OverlayDiagnosticRecord {
  candidateIndex: number;
  accepted: boolean;
  kind?: "cookie" | "modal" | "paywall" | "overlay" | "dialog";
  tag: string;
  role: string | null;
  ariaModal: string | null;
  ariaHidden: string | null;
  visible: boolean;
  connected: boolean;
  boundingRect: { x: number; y: number; width: number; height: number };
  position: string;
  zIndex: number;
  pointerEvents: string;
  areaRatio: number;
  viewportCoverageRatio: number;
  hasBackdrop: boolean;
  blocksCenter: boolean;
  blocksInteractiveCount: number;
  blocksTarget: boolean;
  hitPointsCount: number;
  confidence: number;
  evidence: string[];
  reason: string;
  observationId?: string;
  url?: string;
  title?: string;
}

export interface BlockingOverlaySignal {
  kind: "cookie" | "modal" | "paywall" | "overlay" | "dialog";
  text: string;
  ref?: string;
  tag?: string;
  role?: string | null;
  ariaModal?: string | null;
  visible?: boolean;
  connected?: boolean;
  boundingRect?: { x: number; y: number; width: number; height: number };
  position?: string;
  zIndex?: number;
  pointerEvents?: string;
  areaRatio?: number;
  viewportCoverageRatio?: number;
  hasBackdrop?: boolean;
  blocksCenter?: boolean;
  blocksInteractiveCount?: number;
  blocksTarget?: boolean;
  confidence?: number;
  evidence?: string[];
  reason?: string;
  observationId?: string;
  url?: string;
  title?: string;
}

export interface ObservablePageSnapshot {
  url: string;
  title: string;
  observationId?: string;
  visibleText: string;
  authChallengeDetected: string | null;
  accessBlockedReason: string | null;
  lastHttpStatus?: number | null;
  blockingOverlays?: BlockingOverlaySignal[];
  overlayDiagnostics?: OverlayDiagnosticRecord[];
  paymentOrConfirmationDetected?: string | null;
  permissionPromptDetected?: string | null;
  statusSignals?: string[];
  activeDialogs?: BrowserDialogRecord[];
  pageType?: string;
}

export interface DetectedObstacleResult {
  detected: boolean;
  kind?: ObstacleKind;
  title?: string;
  explanation?: string;
  autoRecoverable?: boolean;
  availableActions?: InterventionAction[];
  recommendedAction?: InterventionAction;
  rawReason?: string;
  diagnostic?: Record<string, unknown>;
}

export interface GoalCompletionInput {
  taskId: string;
  instruction: string;
  additionalInstructions?: AdditionalInstructionItem[];
  researchMode: ResearchMode;
  reportRequested: boolean;
  requestedFields: string[];
  hadRealBrowserSession: boolean;
  finalObservation: ObservablePageSnapshot | null;
  visitedUrls: Set<string> | string[];
  recordedSteps: StepRecord[];
  extractedRecords: Array<Record<string, unknown>>;
  reports: ReportFileRecord[];
  taskDownloads: DownloadRecord[];
  browserDownloads: TrackedBrowserDownload[];
  interventionHistory: InterventionEvent[];
  unresolvedObstacle?: DetectedObstacleResult | null;
  rejectedAnyAction?: boolean;
  finishedSummary?: string | null;
  finishedVerificationNotes?: string;
  consecutiveErrors?: number;
  maxStepsReached?: boolean;
  timedOut?: boolean;
  userStoppedAction?: "finish_partial" | "stop_task" | null;
  userStopNote?: string | null;
  limitations?: string[];
  domMutationEvidence?: string[];
  accessMethod?: string;
  accessAttemptsCount?: number;
  unsupportedSites?: Array<{ url: string; reason: string; kind: string }>;
  playbackDiagnostics?: PlaybackDiagnosticsRecord | null;
}

const DOWNLOAD_GOAL_RE =
  /\b(download|save\s+(?:the\s+)?(?:file|pdf|image|document|doc|attachment|zip|sheet|spreadsheet|report\s+to\s+downloads)|export\s+and\s+download|fetch\s+(?:the\s+)?pdf)\b/i;

const FORM_SUBMISSION_GOAL_RE =
  /\b(submit|fill\s+(?:out|in)|complete\s+(?:the\s+)?form|send\s+(?:enquiry|inquiry|message|form|application)|register|sign\s*up|contact\s+form|book\s+appointment)\b/i;

const WEBSITE_OPERATION_GOAL_RE =
  /\b(add\s+to\s+(?:cart|bag|basket|wishlist)|checkout|buy\s+now|place\s+order|subscribe|upload|delete|update\s+profile|change\s+settings|save\s+changes|log\s*in|sign\s*in|post\s+comment)\b/i;

const REPORT_GENERATION_GOAL_RE =
  /\b(csv|xlsx|excel|spreadsheet|docx|word\s+(?:doc|document|file|version|report)|ms\s+word|json\s+report|pdf\s+(?:report|version|document|file)|(?:prepare|create|generate|save|export|make|format)\s+(?:a\s+|an\s+|neatly\s+formatted\s+|professional\s+)?(?:pdf|word|excel|xlsx|docx)|downloadable\s+report|generate\s+(?:a\s+)?report|export\s+(?:table|list|data))\b/i;

const EXTRACTION_GOAL_RE =
  /\b(extract|scrape|collect|compare|find\s+(?:all|top|best|prices?|details?|list)|get\s+(?:price|prices|details?|specs?|specifications?|records?|table|data)|list\s+(?:all|of))\b/i;

const POSITIVE_OUTCOME_SIGNAL_RE =
  /\b(successfully\s+(?:submitted|saved|updated|uploaded|sent|created|booked|registered|completed|subscribed)|thank\s+you\s+(?:for|!)|submission\s+(?:received|confirmed|successful)|added\s+to\s+(?:cart|bag|basket|wishlist)|in\s+your\s+(?:cart|bag)|cart\s*\(\s*[1-9]\d*\s*\)|order\s+confirmed|confirmation\s+(?:number|id|code)|form\s+submitted|saved\s+successfully|record\s+saved)\b/i;

const NEGATIVE_FORM_SIGNAL_RE =
  /\b(required\s+field|is\s+required|please\s+(?:enter|fill|provide|select|fix|correct)|invalid\s+(?:email|input|phone|format|value|password|code)|validation\s+(?:error|failed)|submission\s+failed|could\s+not\s+submit|error\s+submitting|failed\s+to\s+save)\b/i;

export function inferGoalCategory(
  instruction: string,
  additionalInstructions: AdditionalInstructionItem[] = [],
  researchMode: ResearchMode = "general",
  reportRequested = false
): GoalCategory {
  const combined = [instruction, ...additionalInstructions.map((a) => a.text)]
    .filter(Boolean)
    .join("\n");

  if (DOWNLOAD_GOAL_RE.test(combined)) return "download";
  if (FORM_SUBMISSION_GOAL_RE.test(combined)) return "form_submission";
  if (WEBSITE_OPERATION_GOAL_RE.test(combined)) return "website_operation";
  if (
    researchMode === "multi_item" ||
    researchMode === "single_item" ||
    EXTRACTION_GOAL_RE.test(combined)
  ) {
    if (reportRequested && REPORT_GENERATION_GOAL_RE.test(combined)) {
      return "report_generation";
    }
    return "extraction";
  }
  if (reportRequested || REPORT_GENERATION_GOAL_RE.test(combined)) {
    return "report_generation";
  }
  return "navigation_research";
}

export function buildRequiredOutcomes(params: {
  instruction: string;
  additionalInstructions?: AdditionalInstructionItem[];
  goalCategory: GoalCategory;
  requestedFields?: string[];
  reportRequested?: boolean;
}): string[] {
  const outcomes: string[] = [];
  const { goalCategory, requestedFields = [], reportRequested = false, additionalInstructions = [] } =
    params;

  outcomes.push("Load target webpage(s) in a verified live browser or official API session.");

  if (goalCategory === "download") {
    outcomes.push("Initiate and complete real file download with non-empty verified content.");
  } else if (goalCategory === "form_submission") {
    outcomes.push("Fill required form fields and confirm submission succeeded in live DOM/response.");
  } else if (goalCategory === "website_operation") {
    outcomes.push("Execute requested website operation and observe verified UI/state change confirmation.");
  } else if (goalCategory === "extraction") {
    outcomes.push("Visit authentic source page(s) and extract verified structured record(s).");
    if (requestedFields.length > 0) {
      outcomes.push(`Verify requested fields (${requestedFields.join(", ")}) on source pages.`);
    }
  } else if (goalCategory === "report_generation") {
    outcomes.push("Collect structured data and generate accessible non-empty report artifact(s).");
  } else {
    outcomes.push("Reach target destination and verify requested information or outcome.");
  }

  if (reportRequested && goalCategory !== "report_generation") {
    outcomes.push("Generate requested downloadable report file(s) (CSV/XLSX/PDF/DOCX/JSON).");
  }

  for (const extra of additionalInstructions.slice(0, 4)) {
    if (extra.text?.trim()) {
      outcomes.push(`Honor additional instruction: ${extra.text.trim().slice(0, 120)}`);
    }
  }

  return outcomes;
}

export function detectRuntimeObstacle(input: {
  observation: ObservablePageSnapshot | null;
  trackedDownloads?: TrackedBrowserDownload[];
  failedTaskDownloads?: DownloadRecord[];
  actionError?: string | null;
  unexpectedStateNote?: string | null;
  hasPartialProgress?: boolean;
  hasOfficialApiFallback?: boolean;
  previousUrl?: string | null;
  originatingUrl?: string | null;
}): DetectedObstacleResult {
  const obs = input.observation;
  const hasPartial = Boolean(input.hasPartialProgress);
  const tailActions: InterventionAction[] = hasPartial
    ? ["finish_partial", "stop_task"]
    : ["stop_task"];

  if (input.failedTaskDownloads && input.failedTaskDownloads.length > 0) {
    const failed = input.failedTaskDownloads[0];
    return {
      detected: true,
      kind: "download_failed",
      title: "File download failed",
      explanation: `Download of "${failed.filename}" failed${failed.error_message ? `: ${failed.error_message}` : "."}`,
      autoRecoverable: false,
      availableActions: ["retry", "take_over_browser", "continue_automatically", ...tailActions],
      recommendedAction: "retry",
      rawReason: failed.error_message || "download_failed",
    };
  }

  const failedBrowserDownloads = (input.trackedDownloads || []).filter(
    (d) => d.status === "failed" || (d.status === "completed" && d.bytes <= 0 && !d.filePath)
  );
  if (failedBrowserDownloads.length > 0) {
    const dl = failedBrowserDownloads[0];
    return {
      detected: true,
      kind: "download_failed",
      title: "Browser download did not complete cleanly",
      explanation: `Browser download "${dl.suggestedFilename || dl.url}" failed or produced an empty file${dl.error ? ` (${dl.error})` : ""}.`,
      autoRecoverable: false,
      availableActions: ["retry", "take_over_browser", "continue_automatically", ...tailActions],
      recommendedAction: "retry",
      rawReason: dl.error || "browser_download_failed",
    };
  }

  if (obs) {
    const restriction = detectAccessRestriction({
      url: obs.url,
      previousUrl: input.previousUrl,
      originatingUrl: input.originatingUrl,
      title: obs.title,
      visibleText: obs.visibleText,
      authChallengeDetected: obs.authChallengeDetected,
      accessBlockedReason: obs.accessBlockedReason,
    });

    if (restriction.kind === "google_embedded_auth_blocked") {
      if (restriction.authContext === "third_party_google_sso") {
        const hostLabel = restriction.originatingHost ? ` on ${restriction.originatingHost}` : "";
        return {
          detected: true,
          kind: "third_party_google_sso",
          title: `Third-party "Continue with Google" sign-in required${hostLabel}`,
          explanation:
            restriction.message ||
            "This third-party website redirected to Google Sign-In. Take over the local persistent Edge browser to complete sign-in manually, then return control so Z-Operator can verify your session.",
          autoRecoverable: false,
          availableActions: ["take_over_browser", ...tailActions],
          recommendedAction: "take_over_browser",
          rawReason: `third_party_google_sso${restriction.originatingHost ? `:${restriction.originatingHost}` : ""}`,
        };
      }
      return {
        detected: true,
        kind: "google_oauth_handoff",
        title: "Google Workspace sign-in requires official OAuth",
        explanation:
          restriction.message ||
          "Google blocks embedded browser sign-in. Complete OAuth in your normal browser via Integrations or take over your local Edge session manually.",
        autoRecoverable: false,
        availableActions: ["take_over_browser", ...tailActions],
        recommendedAction: "take_over_browser",
        rawReason: restriction.kind,
      };
    }

    if (restriction.kind === "captcha") {
      return {
        detected: true,
        kind: "captcha",
        title: "Human verification / CAPTCHA detected",
        explanation:
          "The website presented a CAPTCHA or human verification check that cannot and will not be bypassed automatically. Take over the browser to complete it cleanly.",
        autoRecoverable: false,
        availableActions: [
          "take_over_browser",
          ...(input.hasOfficialApiFallback ? (["continue_automatically"] as InterventionAction[]) : []),
          "retry",
          ...tailActions,
        ],
        recommendedAction: "take_over_browser",
        rawReason: restriction.message,
      };
    }

    if (restriction.kind === "mfa") {
      return {
        detected: true,
        kind: "mfa_otp",
        title: "OTP / Multi-Factor Authentication required",
        explanation:
          "This page requires a one-time passcode or multi-factor approval that only you can provide.",
        autoRecoverable: false,
        availableActions: ["take_over_browser", "retry", ...tailActions],
        recommendedAction: "take_over_browser",
        rawReason: restriction.message,
      };
    }

    if (restriction.kind === "login_required") {
      return {
        detected: true,
        kind: "login_required",
        title: "Authentication / Login required",
        explanation:
          "The requested page requires signing in or re-authenticating because no active user session exists.",
        autoRecoverable: false,
        availableActions: [
          "take_over_browser",
          ...(input.hasOfficialApiFallback ? (["continue_automatically"] as InterventionAction[]) : []),
          "retry",
          ...tailActions,
        ],
        recommendedAction: "take_over_browser",
        rawReason: restriction.message,
      };
    }

    if (obs.paymentOrConfirmationDetected) {
      return {
        detected: true,
        kind: "payment_confirmation",
        title: "Payment or final confirmation screen",
        explanation: `${obs.paymentOrConfirmationDetected} Take over the browser to review and confirm manually.`,
        autoRecoverable: false,
        availableActions: ["take_over_browser", ...tailActions],
        recommendedAction: "take_over_browser",
        rawReason: obs.paymentOrConfirmationDetected,
      };
    }

    if (obs.permissionPromptDetected) {
      return {
        detected: true,
        kind: "permission_request",
        title: "Browser or account permission required",
        explanation: `${obs.permissionPromptDetected} Confirm or adjust this permission before continuing.`,
        autoRecoverable: false,
        availableActions: ["take_over_browser", "continue_automatically", ...tailActions],
        recommendedAction: "take_over_browser",
        rawReason: obs.permissionPromptDetected,
      };
    }

    if (
      typeof obs.lastHttpStatus === "number" &&
      obs.lastHttpStatus >= 400 &&
      obs.lastHttpStatus !== 429
    ) {
      const statusCode = obs.lastHttpStatus;
      const isBotBlock = statusCode === 403 || statusCode === 401;
      return {
        detected: true,
        kind: isBotBlock ? "bot_protection" : "website_error",
        title: isBotBlock
          ? `Access restricted by website (HTTP ${statusCode})`
          : `Website returned error (HTTP ${statusCode})`,
        explanation: `Loading ${obs.url || "the page"} returned HTTP ${statusCode}. Autonomous execution paused so you can authenticate, inspect, try an alternative method, or stop cleanly.`,
        autoRecoverable: input.hasOfficialApiFallback,
        availableActions: [
          ...(input.hasOfficialApiFallback || !isBotBlock
            ? (["continue_automatically"] as InterventionAction[])
            : []),
          "take_over_browser",
          "retry",
          ...tailActions,
        ],
        recommendedAction: input.hasOfficialApiFallback
          ? "continue_automatically"
          : isBotBlock
            ? "take_over_browser"
            : "retry",
        rawReason: `HTTP_${statusCode}`,
      };
    }

    if (restriction.kind === "bot_protection" || restriction.kind === "http_blocked") {
      return {
        detected: true,
        kind: "bot_protection",
        title: "Website access restricted / bot protection",
        explanation:
          restriction.message ||
          "The target website restricted automated access. Take over in the browser or switch to a supported public route.",
        autoRecoverable: Boolean(input.hasOfficialApiFallback),
        availableActions: [
          ...(input.hasOfficialApiFallback ? (["continue_automatically"] as InterventionAction[]) : []),
          "take_over_browser",
          "retry",
          ...tailActions,
        ],
        recommendedAction: input.hasOfficialApiFallback ? "continue_automatically" : "take_over_browser",
        rawReason: restriction.message,
      };
    }

    if (obs.activeDialogs && obs.activeDialogs.length > 0) {
      const latest = obs.activeDialogs[obs.activeDialogs.length - 1];
      return {
        detected: true,
        kind: "dialog_prompt",
        title: `Browser ${latest.type} dialog triggered`,
        explanation: `The page triggered a browser dialog: "${latest.message.slice(0, 220)}".`,
        autoRecoverable: false,
        availableActions: ["take_over_browser", "continue_automatically", "retry", ...tailActions],
        recommendedAction: "continue_automatically",
        rawReason: latest.message,
      };
    }

    if (obs.blockingOverlays && obs.blockingOverlays.length > 0) {
      const overlay = obs.blockingOverlays[0];
      const diagnostic = {
        category: "popup_overlay",
        overlayKind: overlay.kind,
        tag: overlay.tag || null,
        role: overlay.role || null,
        ariaModal: overlay.ariaModal || null,
        visible: overlay.visible ?? true,
        connected: overlay.connected ?? true,
        boundingRect: overlay.boundingRect || null,
        position: overlay.position || null,
        zIndex: overlay.zIndex ?? null,
        pointerEvents: overlay.pointerEvents || null,
        viewportCoverageRatio: overlay.viewportCoverageRatio ?? null,
        hasBackdrop: overlay.hasBackdrop ?? false,
        blocksCenter: overlay.blocksCenter ?? false,
        blocksInteractiveCount: overlay.blocksInteractiveCount ?? 0,
        blocksTarget: overlay.blocksTarget ?? false,
        confidence: overlay.confidence ?? null,
        evidence: overlay.evidence || [],
        reason: overlay.reason || "verified_blocking_overlay",
        observationId: overlay.observationId || obs.observationId || null,
        url: obs.url || overlay.url || null,
        title: obs.title || overlay.title || null,
      };
      console.info("[ZOP-OBSTACLE]", JSON.stringify({ decision: "pause_for_obstacle", ...diagnostic }));
      return {
        detected: true,
        kind: "popup_overlay",
        title:
          overlay.kind === "paywall"
            ? "Paywall or subscription gate blocking content"
            : "Blocking popup / modal overlay detected",
        explanation: `A visible ${overlay.kind} overlay is blocking page interaction: "${overlay.text.slice(0, 180)}".`,
        autoRecoverable: overlay.kind === "cookie" || overlay.kind === "modal" || overlay.kind === "overlay",
        availableActions:
          overlay.kind === "paywall"
            ? ["take_over_browser", "continue_automatically", ...tailActions]
            : ["continue_automatically", "take_over_browser", "retry", ...tailActions],
        recommendedAction: overlay.kind === "paywall" ? "take_over_browser" : "continue_automatically",
        rawReason: overlay.text.slice(0, 120),
        diagnostic,
      };
    }
  }

  if (input.unexpectedStateNote) {
    return {
      detected: true,
      kind: "unexpected_page_state",
      title: "Unexpected page state after action",
      explanation: input.unexpectedStateNote,
      autoRecoverable: false,
      availableActions: ["retry", "take_over_browser", "continue_automatically", ...tailActions],
      recommendedAction: "retry",
      rawReason: input.unexpectedStateNote,
    };
  }

  if (input.actionError) {
    const errLower = input.actionError.toLowerCase();
    const isNav =
      /err_name_not_resolved|err_connection|err_timed_out|navigation|net::|timeout/.test(errLower);
    const isMissingEl =
      /no element found|not found|not visible|strict mode violation|waiting for selector|ref /.test(
        errLower
      );
    return {
      detected: true,
      kind: isNav ? "navigation_interrupted" : isMissingEl ? "missing_element" : "website_error",
      title: isNav
        ? "Navigation interrupted or timed out"
        : isMissingEl
          ? "Expected page control not found"
          : "Action could not complete on page",
      explanation: input.actionError,
      autoRecoverable: false,
      availableActions: ["retry", "take_over_browser", "continue_automatically", ...tailActions],
      recommendedAction: "retry",
      rawReason: input.actionError,
    };
  }

  return { detected: false };
}

export function buildInterventionPrompt(params: {
  obstacle: DetectedObstacleResult;
  unfinishedAction: string;
  completedSummary: string[];
  remainingSummary: string[];
  targetUrl: string | null;
  screenshotPath: string | null;
}): PendingIntervention {
  const actions: InterventionAction[] =
    params.obstacle.availableActions && params.obstacle.availableActions.length > 0
      ? params.obstacle.availableActions
      : ["take_over_browser", "retry", "stop_task"];
  const canFinishPartial = actions.includes("finish_partial");

  return {
    id: crypto.randomUUID(),
    obstacle_kind: params.obstacle.kind || "unexpected_page_state",
    title: params.obstacle.title || "Human action required",
    explanation:
      params.obstacle.explanation ||
      "An unexpected obstacle prevented Z-Operator from completing this step.",
    unfinished_action: params.unfinishedAction,
    completed_summary: params.completedSummary.slice(0, 12),
    remaining_summary: params.remainingSummary.slice(0, 12),
    target_url: params.targetUrl,
    screenshot_path: params.screenshotPath,
    available_actions: actions,
    recommended_action: params.obstacle.recommendedAction || actions[0],
    can_finish_partial: canFinishPartial,
    created_at: new Date().toISOString(),
  };
}

export function evaluateGoalCompletion(input: GoalCompletionInput): VerificationRecord {
  const visitedArr = Array.from(input.visitedUrls || []).filter(
    (u) => typeof u === "string" && u.trim() && u !== "about:blank"
  );
  const nonSearchVisited = visitedArr.filter((u) => !isSearchResultsUrl(u));
  const goalCategory = inferGoalCategory(
    input.instruction,
    input.additionalInstructions || [],
    input.researchMode,
    input.reportRequested
  );
  const requiredOutcomes = buildRequiredOutcomes({
    instruction: input.instruction,
    additionalInstructions: input.additionalInstructions || [],
    goalCategory,
    requestedFields: input.requestedFields,
    reportRequested: input.reportRequested,
  });

  const browserEvidence: string[] = [];
  const completedRequirements: string[] = [];
  const incompleteRequirements: string[] = [];
  const checks: Record<string, boolean> = {};

  const finalObs = input.finalObservation;
  if (finalObs?.url && finalObs.url !== "about:blank") {
    browserEvidence.push(`Live page URL verified: ${finalObs.url}`);
  }
  if (finalObs?.title) {
    browserEvidence.push(`Page title observed: "${finalObs.title}"`);
  }
  if (typeof finalObs?.lastHttpStatus === "number") {
    browserEvidence.push(`Navigation HTTP status: ${finalObs.lastHttpStatus}`);
  }

  checks.real_browser_or_api_used =
    input.hadRealBrowserSession || (input.accessMethod === "official_api" && input.extractedRecords.length > 0);
  if (!checks.real_browser_or_api_used) {
    incompleteRequirements.push("No live browser session or verified official API session ran.");
  }

  checks.page_loaded = Boolean(
    (finalObs && finalObs.url && finalObs.url !== "about:blank" && (!finalObs.lastHttpStatus || finalObs.lastHttpStatus < 400)) ||
      (input.accessMethod === "official_api" && input.extractedRecords.length > 0)
  );
  if (checks.page_loaded) {
    completedRequirements.push("Loaded target destination cleanly without fatal HTTP error.");
  } else {
    incompleteRequirements.push("Target webpage did not load with a healthy accessible page state.");
  }

  // Check obstacles (live unresolved obstacle or failed error page)
  const hasLiveBlockingObstacle = Boolean(input.unresolvedObstacle?.detected);
  if (hasLiveBlockingObstacle && input.unresolvedObstacle) {
    checks.no_unresolved_obstacle = false;
    incompleteRequirements.push(
      `Unresolved obstacle (${input.unresolvedObstacle.kind}): ${input.unresolvedObstacle.explanation}`
    );
  } else if (finalObs?.authChallengeDetected) {
    checks.no_unresolved_obstacle = false;
    incompleteRequirements.push(`Active authentication/CAPTCHA challenge remains: ${finalObs.authChallengeDetected}`);
  } else if (finalObs?.accessBlockedReason) {
    checks.no_unresolved_obstacle = false;
    incompleteRequirements.push(`Website access block remains: ${finalObs.accessBlockedReason}`);
  } else {
    checks.no_unresolved_obstacle = true;
  }

  if (input.rejectedAnyAction) {
    checks.human_approvals_satisfied = false;
    incompleteRequirements.push("One or more required consequential actions were rejected by human review.");
  }

  // Goal-specific concrete evidence verification
  const verifiedRecords = input.extractedRecords.filter((r) => r.verification_status === "verified");
  const partialRecords = input.extractedRecords.filter((r) => r.verification_status === "partial");
  const unverifiedRecords = input.extractedRecords.filter((r) => r.verification_status === "unverified");
  const unavailableRecords = input.extractedRecords.filter((r) => r.verification_status === "unavailable");

  const doneSteps = input.recordedSteps.filter((s) => s.status === "done" || s.status === "recovered");
  const failedSteps = input.recordedSteps.filter((s) => s.status === "error");

  const completedAppDownloads = input.taskDownloads.filter(
    (d) => (d.status === "completed" || d.status === "ready") && (d.size_bytes > 0 || d.bytes_downloaded > 0)
  );
  const pendingAppDownloads = input.taskDownloads.filter(
    (d) => d.status === "pending_approval" || d.status === "downloading" || d.status === "transferring"
  );
  const failedAppDownloads = input.taskDownloads.filter((d) => d.status === "failed" || d.status === "rejected");
  const completedBrowserDownloads = input.browserDownloads.filter(
    (d) => d.status === "completed" && d.bytes > 0
  );
  const failedBrowserDownloads = input.browserDownloads.filter(
    (d) => d.status === "failed" || (d.status === "completed" && d.bytes <= 0 && !d.filePath)
  );

  let verificationMethod = "DOM & browser session inspection";

  if (goalCategory === "download") {
    verificationMethod = "Download event + file metadata + byte-size verification";
    const totalSuccessfulDownloads = completedAppDownloads.length + completedBrowserDownloads.length;
    checks.download_completed = totalSuccessfulDownloads > 0 && failedAppDownloads.length === 0 && failedBrowserDownloads.length === 0;
    for (const d of completedAppDownloads) {
      browserEvidence.push(`Download verified: "${d.safe_filename}" (${d.size_bytes} bytes, status=${d.status})`);
    }
    for (const d of completedBrowserDownloads) {
      browserEvidence.push(`Browser download verified: "${d.suggestedFilename}" (${d.bytes} bytes)`);
    }
    if (checks.download_completed) {
      completedRequirements.push(`Completed ${totalSuccessfulDownloads} verified non-empty file download(s).`);
    } else if (pendingAppDownloads.length > 0) {
      incompleteRequirements.push(
        `Queued ${pendingAppDownloads.length} download(s) awaiting user approval in Local Download Bridge — file transfer not completed yet.`
      );
    } else if (failedAppDownloads.length > 0 || failedBrowserDownloads.length > 0) {
      incompleteRequirements.push("Requested file download failed or produced an incomplete/empty file.");
    } else {
      incompleteRequirements.push("No completed file download was verified by browser or backend download events.");
    }
  } else if (goalCategory === "form_submission" || goalCategory === "website_operation") {
    verificationMethod = "DOM confirmation signal, mutation diff & network response inspection";
    const combinedText = [
      finalObs?.visibleText || "",
      ...(finalObs?.statusSignals || []),
      ...(input.domMutationEvidence || []),
    ].join(" ");
    const hasPositiveDomConfirmation =
      POSITIVE_OUTCOME_SIGNAL_RE.test(combinedText) || (input.domMutationEvidence?.length || 0) > 0;
    const hasNegativeFormError = NEGATIVE_FORM_SIGNAL_RE.test(finalObs?.visibleText || "");
    const actionSteps = doneSteps.filter((s) =>
      ["click", "fill", "select", "check", "press_key"].includes(String(s.tool_name || ""))
    );

    if (input.domMutationEvidence?.length) {
      for (const ev of input.domMutationEvidence.slice(0, 6)) {
        browserEvidence.push(`DOM change observed: ${ev}`);
      }
    }
    if (finalObs?.statusSignals?.length) {
      for (const sig of finalObs.statusSignals.slice(0, 4)) {
        browserEvidence.push(`DOM status banner: ${sig}`);
      }
    }

    const hasSubmitAction = actionSteps.some(
      (s) =>
        s.tool_name === "click" ||
        s.tool_name === "press_key" ||
        /\b(submit|save|send|apply|register|confirm|checkout|order|create)\b/i.test(s.description || "")
    );

    checks.operation_confirmed =
      !hasNegativeFormError &&
      !hasLiveBlockingObstacle &&
      (goalCategory === "form_submission"
        ? hasSubmitAction && hasPositiveDomConfirmation
        : hasPositiveDomConfirmation ||
          (hasSubmitAction &&
            nonSearchVisited.length > 0 &&
            !input.maxStepsReached &&
            !input.timedOut &&
            (input.consecutiveErrors || 0) === 0));

    if (checks.operation_confirmed) {
      completedRequirements.push(
        hasPositiveDomConfirmation
          ? "Confirmed operation / submission outcome directly in live webpage state."
          : "Executed browser controls on target webpage without validation or navigation errors."
      );
    } else {
      incompleteRequirements.push(
        hasNegativeFormError
          ? "Page displays validation or submission errors — operation/form not accepted."
          : goalCategory === "form_submission" && !hasSubmitAction
            ? "Form submission action (click/submit) was never executed."
            : "Target operation or submission did not produce verifiable confirmation in live page state."
      );
    }
  } else if (goalCategory === "extraction" || input.researchMode === "single_item" || input.researchMode === "multi_item") {
    verificationMethod = "Source URL provenance + field-level DOM extraction check";
    checks.non_search_source_verified = nonSearchVisited.length > 0 || input.accessMethod === "official_api";
    checks.records_extracted = input.extractedRecords.length > 0;
    checks.required_fields_verified =
      input.extractedRecords.length > 0 &&
      verifiedRecords.length > 0 &&
      unverifiedRecords.length === 0 &&
      partialRecords.length === 0;

    if (nonSearchVisited.length > 0) {
      browserEvidence.push(`Verified ${nonSearchVisited.length} non-search source page(s).`);
    }
    browserEvidence.push(
      `Extracted ${input.extractedRecords.length} record(s): ${verifiedRecords.length} verified, ${partialRecords.length} partial, ${unverifiedRecords.length} unverified, ${unavailableRecords.length} unavailable.`
    );

    if (checks.non_search_source_verified) {
      completedRequirements.push("Visited real non-search source page(s) (not only search listings).");
    } else {
      incompleteRequirements.push("Only search result pages were visited — no primary source page verified.");
    }

    if (checks.required_fields_verified) {
      completedRequirements.push(`Verified all ${verifiedRecords.length} extracted record(s) with requested fields.`);
    } else {
      incompleteRequirements.push(
        input.extractedRecords.length === 0
          ? "No structured records were extracted."
          : `Record verification incomplete (${verifiedRecords.length} verified, ${partialRecords.length} partial, ${unverifiedRecords.length} unverified).`
      );
    }
  } else if (goalCategory === "report_generation") {
    verificationMethod = "Report file integrity & data non-emptiness verification";
    const validReports = input.reports.filter((r) => r.size_bytes > 0);
    checks.report_generated = validReports.length > 0 && (input.extractedRecords.length > 0 || doneSteps.length > 1);
    for (const r of validReports.slice(0, 4)) {
      browserEvidence.push(`Report stored: ${r.filename} (${r.record_count} rows, ${r.size_bytes} bytes)`);
    }
    if (checks.report_generated) {
      completedRequirements.push(`Generated ${validReports.length} non-empty report artifact(s).`);
    } else {
      incompleteRequirements.push("Requested report artifact was not generated with verified data.");
    }
  } else {
    // navigation_research
    verificationMethod = "Live browser URL, title & executed action trace verification";
    const substantiveActions = doneSteps.filter(
      (s) => !["plan", "launch_browser"].includes(String(s.tool_name || ""))
    );
    checks.navigation_goal_achieved =
      nonSearchVisited.length > 0 && substantiveActions.length > 0 && !hasLiveBlockingObstacle;
    browserEvidence.push(`Visited ${visitedArr.length} URL(s) across ${substantiveActions.length} completed step(s).`);
    if (checks.navigation_goal_achieved) {
      completedRequirements.push("Navigated to target destination and completed requested inspection/steps.");
    } else {
      incompleteRequirements.push("Target navigation or research destination was not reached cleanly.");
    }
  }

  if (input.reportRequested && input.reports.length > 0) {
    const validReports = input.reports.filter((r) => r.size_bytes > 0);
    checks.requested_report_stored = validReports.length > 0;
    if (validReports.length > 0) {
      completedRequirements.push(`Stored ${validReports.length} report file(s) (${validReports.map((r) => r.format).join(", ")}).`);
      browserEvidence.push(`Report artifact(s) ready: ${validReports.map((r) => r.filename).join(", ")}`);
    } else {
      incompleteRequirements.push("Requested report file(s) are empty or failed to save.");
    }
  }

  const requiresPlaybackCheck =
    Boolean(input.playbackDiagnostics) || isMediaPlaybackRequest(input.instruction, finalObs?.url);
  if (requiresPlaybackCheck) {
    const pd = input.playbackDiagnostics;
    if (pd && pd.verified) {
      checks.video_playback_verified = true;
      completedRequirements.push(
        `Verified live video playback advanced by ${pd.advance_seconds.toFixed(2)}s.`
      );
      browserEvidence.push(pd.summary);
    } else if (pd) {
      checks.video_playback_verified = false;
      incompleteRequirements.push(`Video playback verification failed (${pd.status}): ${pd.summary}`);
      browserEvidence.push(`Playback diagnostics (${pd.status}): ${pd.summary}`);
    } else {
      checks.video_playback_verified = false;
      incompleteRequirements.push(
        "Media playback was requested, but live playback progress (currentTime advancing) was never verified."
      );
    }
  }

  if (input.timedOut) {
    checks.completed_within_budget = false;
    incompleteRequirements.push("Execution exceeded configured task timeout before confirming all steps.");
  } else if (input.maxStepsReached && incompleteRequirements.length > 0) {
    checks.completed_within_budget = false;
    incompleteRequirements.push("Execution reached maximum step limit before verifying final goal.");
  } else {
    checks.completed_within_budget =
      input.recordedSteps.length > 0 && (input.consecutiveErrors || 0) < 3;
    if (!checks.completed_within_budget && !incompleteRequirements.some((x) => x.includes("step"))) {
      incompleteRequirements.push("Task suffered repeated errors or recorded no verified steps.");
    }
  }

  // Decide terminal status strictly from verified evidence (never optimistic assumptions)
  const hasAnyCompletedWork =
    verifiedRecords.length > 0 ||
    partialRecords.length > 0 ||
    completedAppDownloads.length > 0 ||
    completedBrowserDownloads.length > 0 ||
    pendingAppDownloads.length > 0 ||
    input.reports.length > 0 ||
    (input.domMutationEvidence?.length || 0) > 0 ||
    Boolean(checks.operation_confirmed) ||
    Boolean(checks.report_generated) ||
    Boolean(checks.download_completed) ||
    (goalCategory === "navigation_research" && Boolean(checks.navigation_goal_achieved));

  let finalDecision: TaskStatus;
  if (input.userStoppedAction === "stop_task") {
    if (hasLiveBlockingObstacle && !hasAnyCompletedWork) {
      finalDecision = "blocked";
    } else if (hasAnyCompletedWork) {
      finalDecision = "partial";
    } else {
      finalDecision = "blocked";
    }
  } else if (input.userStoppedAction === "finish_partial") {
    finalDecision = hasAnyCompletedWork ? "partial" : "blocked";
  } else {
    const allChecksPass = Object.values(checks).every(Boolean);
    const gateConditionsMet =
      allChecksPass &&
      incompleteRequirements.length === 0 &&
      browserEvidence.length > 0 &&
      !input.rejectedAnyAction &&
      !hasLiveBlockingObstacle;

    if (gateConditionsMet) {
      finalDecision = "completed";
    } else if (
      input.playbackDiagnostics &&
      !input.playbackDiagnostics.verified &&
      input.playbackDiagnostics.status === "needs_user_action"
    ) {
      finalDecision = "needs_user_action";
    } else if (hasLiveBlockingObstacle && !hasAnyCompletedWork) {
      finalDecision = "blocked";
    } else if (hasLiveBlockingObstacle || input.rejectedAnyAction || hasAnyCompletedWork) {
      // Blocked without meaningful partial output -> blocked; with meaningful progress -> partial (or blocked if blocked mid-goal with only navigation)
      if (hasLiveBlockingObstacle && verifiedRecords.length === 0 && completedAppDownloads.length === 0 && completedBrowserDownloads.length === 0 && (input.domMutationEvidence?.length || 0) === 0) {
        finalDecision = "blocked";
      } else if (hasAnyCompletedWork) {
        finalDecision = "partial";
      } else {
        finalDecision = "failed";
      }
    } else if (failedSteps.length > 0) {
      finalDecision = "failed";
    } else {
      finalDecision = "failed";
    }
  }

  const resolvedInterventions = input.interventionHistory.filter((i) => i.resolved).length;
  const unresolvedInterventions = input.interventionHistory.filter((i) => !i.resolved).length;
  if (resolvedInterventions > 0) {
    browserEvidence.push(`Human intervention(s) resolved cleanly: ${resolvedInterventions}.`);
  }
  if (unresolvedInterventions > 0) {
    browserEvidence.push(`Unresolved human intervention(s): ${unresolvedInterventions}.`);
  }

  const summary =
    input.finishedSummary?.trim() ||
    (finalDecision === "completed"
      ? `Verified goal completion (${goalCategory}) against ${browserEvidence.length} browser evidence item(s).`
      : `Task ended as ${finalDecision.toUpperCase()} (${goalCategory}): ${incompleteRequirements[0] || "goal requirements not fully satisfied."}`);

  return {
    passed: finalDecision === "completed",
    gate_verified: true,
    original_objective: input.instruction,
    goal_category: goalCategory,
    required_outcomes: requiredOutcomes,
    completed_requirements: completedRequirements,
    incomplete_requirements: incompleteRequirements,
    verification_method: verificationMethod,
    browser_evidence: browserEvidence,
    final_decision: finalDecision,
    checks,
    details: {
      final_url: finalObs?.url ?? null,
      final_title: finalObs?.title ?? null,
      last_http_status: finalObs?.lastHttpStatus ?? null,
      extracted_count: input.extractedRecords.length,
      verified_count: verifiedRecords.length,
      partial_count: partialRecords.length,
      unverified_count: unverifiedRecords.length,
      unavailable_count: unavailableRecords.length,
      downloads_completed: completedAppDownloads.length + completedBrowserDownloads.length,
      downloads_pending_approval: pendingAppDownloads.length,
      downloads_failed: failedAppDownloads.length + failedBrowserDownloads.length,
      reports_count: input.reports.length,
      pages_visited: visitedArr.length,
      non_search_pages_visited: nonSearchVisited.length,
      access_method: input.accessMethod || "playwright",
      access_attempts_count: input.accessAttemptsCount || 0,
      unsupported_sites: input.unsupportedSites || [],
      limitations: input.limitations || [],
      verification_notes: input.finishedVerificationNotes || "",
      user_stop_note: input.userStopNote || null,
    },
    summary,
    evidence: browserEvidence,
  };
}

/**
 * Mandatory backend completion gate enforced by store.updateTask().
 * Rejects any attempt to transition a task to COMPLETED without verified backend
 * goal verification evidence and zero incomplete requirements.
 */
export function enforceTaskCompletionTransition(
  existing: TaskRecord,
  updated: TaskRecord
): void {
  if (updated.status !== "completed" || existing.status === "completed") {
    return;
  }
  const v = updated.verification;
  if (!v || v.passed !== true || v.gate_verified !== true) {
    throw new Error(
      `Completion verification gate rejected marking task ${updated.id} as COMPLETED: missing verified backend goal verification.`
    );
  }
  if (v.final_decision && v.final_decision !== "completed") {
    throw new Error(
      `Completion verification gate rejected marking task ${updated.id} as COMPLETED: verification final_decision is "${v.final_decision}".`
    );
  }
  if (Array.isArray(v.incomplete_requirements) && v.incomplete_requirements.length > 0) {
    throw new Error(
      `Completion verification gate rejected marking task ${updated.id} as COMPLETED: ${v.incomplete_requirements.length} incomplete requirement(s) remain (${v.incomplete_requirements[0]}).`
    );
  }
  const evidenceCount = Array.isArray(v.browser_evidence)
    ? v.browser_evidence.length
    : Array.isArray(v.evidence)
      ? v.evidence.length
      : 0;
  if (evidenceCount === 0) {
    throw new Error(
      `Completion verification gate rejected marking task ${updated.id} as COMPLETED: no concrete browser evidence recorded.`
    );
  }
  if (updated.pending_intervention) {
    throw new Error(
      `Completion verification gate rejected marking task ${updated.id} as COMPLETED: pending human intervention "${updated.pending_intervention.title}" is still unresolved.`
    );
  }
}
