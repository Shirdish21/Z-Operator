import React, { useEffect, useState } from "react";
import {
  Pause,
  Play,
  Square,
  Hand,
  RotateCcw,
  Globe,
  Clock,
  CheckCircle2,
  Circle,
  Loader2,
  XCircle,
  AlertTriangle,
  Send,
  MessageSquarePlus,
  ShieldCheck,
  ExternalLink,
  Cloud,
  CloudOff,
  RefreshCw,
  Layers,
  PlayCircle,
  CornerDownRight,
} from "lucide-react";
import { apiFetch } from "../api.js";
import TaskInput from "../components/TaskInput.jsx";
import Timeline from "../components/Timeline.jsx";
import ReportPanel from "../components/ReportPanel.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import GlowCard from "../components/GlowCard.jsx";
import VoiceMicButton from "../components/VoiceMicButton.jsx";
import { BrowserTypeBadge } from "../components/BrowserSelector.jsx";

const DEFAULT_TASK_TIMEOUT_MS = 600_000;

function formatDuration(ms) {
  if (!ms || ms < 0) return "0s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function formatTimeoutLimit(ms) {
  const totalSec = Math.round((ms || DEFAULT_TASK_TIMEOUT_MS) / 1000);
  if (totalSec % 60 === 0) {
    return `${totalSec / 60}m (${totalSec}s)`;
  }
  return `${totalSec}s`;
}

export default function WorkspaceView({
  task,
  steps,
  reports,
  isSubmitting,
  decisionSubmitting = false,
  interventionSubmitting = false,
  errorMessage,
  onRunTask,
  onPause,
  onResume,
  onCancel,
  onTakeover,
  onReturnControl,
  onDecision,
  onInterventionAction,
  onRerun,
  onOpenSessions,
  onReportsGenerated,
  onSendAdditionalInstruction,
  onContinueTask,
  onFocusTaskTab,
  onRunPlaybackCheck,
  accessNotice = null,
  cloudSyncStatus = "local_only",
  screenshotSyncSummary = null,
  onStartGoogleHandoff,
}) {
  const isTerminal = Boolean(
    task && ["completed", "partial", "blocked", "failed", "cancelled"].includes(task.status)
  );
  const isRunning = Boolean(
    task && ["planning", "running", "resuming"].includes(task.status)
  );
  const isWaitingApproval = task?.status === "waiting_for_approval";
  const isAwaitingDecision = task?.status === "awaiting_decision";
  const isNeedsUserAction = task?.status === "needs_user_action";
  const isPaused = task?.status === "paused";
  const isInFlight = Boolean(
    !isTerminal &&
      (isRunning || isWaitingApproval || isAwaitingDecision || isNeedsUserAction || isPaused)
  );
  const hasLiveSession = Boolean(task?.session_id) && !isTerminal;
  const isManual = Boolean(task?.manual_takeover) && !isTerminal;
  const configuredTimeoutMs = task?.task_timeout_ms || DEFAULT_TASK_TIMEOUT_MS;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [extraInstruction, setExtraInstruction] = useState("");
  const [extraSending, setExtraSending] = useState(false);
  const [extraFeedback, setExtraFeedback] = useState("");
  const [extraError, setExtraError] = useState("");
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffStatus, setHandoffStatus] = useState("");
  const [taskShotsMeta, setTaskShotsMeta] = useState(null);
  const [shotSyncBusy, setShotSyncBusy] = useState(false);
  const [shotSyncMessage, setShotSyncMessage] = useState("");
  const [shotSyncError, setShotSyncError] = useState("");
  const [interventionNote, setInterventionNote] = useState("");
  const [continueBusy, setContinueBusy] = useState(false);
  const [playbackBusy, setPlaybackBusy] = useState(false);

  useEffect(() => {
    setInterventionNote("");
  }, [task?.pending_intervention?.id]);

  const effectiveAccessMethod =
    accessNotice?.method ||
    task?.verification?.details?.access_method ||
    (Array.isArray(steps) && steps.some((s) => s.tool_name === "google_oauth_handoff")
      ? "oauth_api"
      : Array.isArray(steps) && steps.some((s) => s.tool_name === "official_api_fetch")
        ? "official_api"
        : task
          ? "playwright"
          : null);

  const ACCESS_METHOD_META = {
    playwright: { label: "Playwright Browser", cls: "border-[#525252]/70 bg-[#000000]/60 text-white" },
    official_api: { label: "Official API", cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300" },
    oauth_api: { label: "Google OAuth Handoff", cls: "border-blue-500/40 bg-blue-500/10 text-blue-300" },
    human_takeover: { label: "Human Takeover", cls: "border-amber-500/40 bg-amber-500/10 text-amber-300" },
    unsupported: { label: "Restricted / Unsupported", cls: "border-rose-500/40 bg-rose-500/10 text-rose-300" },
  };
  const accessBadge = effectiveAccessMethod ? ACCESS_METHOD_META[effectiveAccessMethod] || null : null;

  const handleGoogleOAuthHandoff = async (kind = "workspace_oauth", scopes = []) => {
    if (!onStartGoogleHandoff || handoffBusy) return;
    setHandoffBusy(true);
    setHandoffStatus("");
    try {
      const result = await onStartGoogleHandoff({ kind, scopes });
      setHandoffStatus(
        result?.message ||
          (kind === "third_party_google_sso"
            ? "Manual takeover opened. Complete Google sign-in in your local Edge browser, then click Return Control."
            : "Workspace OAuth initiated. Finish consent in your system browser and verify status in Integrations.")
      );
    } catch (err) {
      setHandoffStatus(err?.message || "Could not launch Google authorization handoff.");
    } finally {
      setHandoffBusy(false);
    }
  };

  const handleSubmitExtraInstruction = async (e) => {
    e.preventDefault();
    const cleaned = extraInstruction.trim();
    if (!cleaned || extraSending || !onSendAdditionalInstruction) return;
    setExtraSending(true);
    setExtraError("");
    setExtraFeedback("");
    try {
      const reqId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const res = await onSendAdditionalInstruction(cleaned, reqId);
      setExtraInstruction("");
      if (res?.continued) {
        setExtraFeedback(
          `Executing immediately in continuation attempt #${res.task?.attempt_number || 2}.`
        );
      } else if (res?.duplicate) {
        setExtraFeedback("Instruction already received.");
      } else if (res?.auto_resumed || res?.instant_execution) {
        setExtraFeedback("Instruction received → Executing immediately.");
      } else {
        setExtraFeedback("Instruction received and processing immediately.");
      }
      setTimeout(() => setExtraFeedback(""), 4500);
    } catch (err) {
      setExtraError(err?.message || "Failed to send additional instruction.");
    } finally {
      setExtraSending(false);
    }
  };

  const handleContinueClick = async () => {
    if (!task?.id || !onContinueTask || continueBusy) return;
    setContinueBusy(true);
    setExtraError("");
    try {
      await onContinueTask(task.id);
    } catch (err) {
      setExtraError(err?.message || "Failed to continue task.");
    } finally {
      setContinueBusy(false);
    }
  };

  const handleVerifyPlaybackClick = async () => {
    if (!task?.id || !onRunPlaybackCheck || playbackBusy) return;
    setPlaybackBusy(true);
    setExtraError("");
    try {
      await onRunPlaybackCheck(task.id);
    } catch (err) {
      setExtraError(err?.message || "Playback verification failed.");
    } finally {
      setPlaybackBusy(false);
    }
  };

  const canAcceptAdditional = Boolean(task);
  const showsPlaybackButton = Boolean(
    task &&
      (task.playback_diagnostics ||
        /youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com/i.test(task.current_url || task.target_url || ""))
  );
  const INSTRUCTION_STATUS_META = {
    received: { label: "Received", cls: "border-[#525252]/70 bg-[#171717] text-[#D4D4D4]" },
    queued: { label: "Queued", cls: "border-indigo-500/50 bg-indigo-500/15 text-indigo-200" },
    resuming: { label: "Resuming", cls: "border-blue-500/50 bg-blue-500/15 text-blue-200" },
    processing: { label: "Processing", cls: "border-sky-500/50 bg-sky-500/15 text-sky-200" },
    executing: { label: "Executing", cls: "border-amber-500/50 bg-amber-500/15 text-amber-200" },
    applied: { label: "Applied", cls: "border-emerald-500/40 bg-emerald-500/15 text-emerald-200" },
    blocked: { label: "Blocked", cls: "border-rose-500/50 bg-rose-500/15 text-rose-200" },
  };

  useEffect(() => {
    if (!isInFlight) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isInFlight, task?.id]);

  useEffect(() => {
    if (!task?.id) {
      setTaskShotsMeta(null);
      return;
    }
    let cancelled = false;
    apiFetch(`/api/tasks/${encodeURIComponent(task.id)}/screenshots`)
      .then((res) => {
        if (!cancelled) setTaskShotsMeta(res);
      })
      .catch(() => {
        if (!cancelled) setTaskShotsMeta(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    task?.id,
    task?.status,
    steps.length,
    cloudSyncStatus,
    screenshotSyncSummary?.synced,
    screenshotSyncSummary?.quota_exceeded,
    screenshotSyncSummary?.failed,
  ]);

  const effectiveQueueState =
    screenshotSyncSummary?.queue_state || taskShotsMeta?.queue_state || null;
  const isDailyQuotaPaused = Boolean(
    effectiveQueueState?.paused &&
      effectiveQueueState?.error_category === "daily_quota_exhausted"
  );

  const handleSyncTaskScreenshots = async (probe = false) => {
    if (!task?.id || shotSyncBusy) return;
    if (isDailyQuotaPaused && !probe) {
      setShotSyncMessage("");
      setShotSyncError(
        "Cloud synchronization paused — Firestore daily quota exhausted. All screenshots are safely retained locally."
      );
      return;
    }
    setShotSyncBusy(true);
    setShotSyncError("");
    setShotSyncMessage("");
    try {
      const res = await apiFetch("/api/screenshots/migrate", {
        method: "POST",
        body: { force: false, probe },
      });
      const refreshed = await apiFetch(`/api/tasks/${encodeURIComponent(task.id)}/screenshots`);
      setTaskShotsMeta(refreshed);
      if (res?.blocked_by_quota || (res?.paused && res?.error_category === "daily_quota_exhausted")) {
        setShotSyncError(
          "Cloud synchronization paused — Firestore daily quota exhausted. All screenshots are safely retained locally."
        );
      } else if (res?.halted_reason || (res?.failed || 0) > 0) {
        setShotSyncError(
          res?.halted_reason || `${res.failed} screenshot(s) failed to sync to Cloud Firestore.`
        );
      } else if ((res?.deferred_backoff || 0) > 0 && (res?.migrated || 0) === 0) {
        setShotSyncMessage(
          `Sync paused briefly due to backoff for ${res.deferred_backoff} screenshot(s). All images are safely saved locally.`
        );
      } else {
        setShotSyncMessage(
          res?.migrated > 0
            ? `Synced ${res.migrated} screenshot(s) to Cloud Firestore.`
            : "All cached screenshots are already synced to Cloud Firestore."
        );
      }
    } catch (err) {
      setShotSyncError(err?.message || "Failed syncing screenshots to Cloud Firestore.");
    } finally {
      setShotSyncBusy(false);
    }
  };

  const startedAtMs = task?.started_at
    ? Date.parse(task.started_at)
    : task?.created_at
      ? Date.parse(task.created_at)
      : null;
  const liveElapsedMs =
    isInFlight && startedAtMs && Number.isFinite(startedAtMs)
      ? Math.max(0, nowMs - startedAtMs)
      : typeof task?.elapsed_ms === "number"
        ? task.elapsed_ms
        : null;
  const remainingMs =
    liveElapsedMs !== null ? Math.max(0, configuredTimeoutMs - liveElapsedMs) : null;
  const pendingDecision = isAwaitingDecision ? task?.pending_decision : null;
  const pendingIntervention = !isTerminal && !isManual ? task?.pending_intervention : null;

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-white">
          New Task &amp; Execution Workspace
        </h2>
        <p className="text-xs text-[#A3A3A3]">
          Launch an autonomous browser run and supervise real Playwright actions, approvals, and extracted outputs live.
        </p>
      </div>

      <TaskInput onRun={onRunTask} disabled={isSubmitting} />

      {errorMessage && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {task && (
        <GlowCard className="p-5" glow={isInFlight} glowColor="rgba(59, 130, 246, 0.18)">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={task.status} />
                <BrowserTypeBadge
                  browserType={task.browser_type || "managed"}
                  connectionStatus={task.browser_connection_status}
                  profileId={task.browser_profile_id}
                />
                {isManual && <StatusBadge status="manual_takeover" />}
                {accessBadge && (
                  <span className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 font-mono text-[10px] ${accessBadge.cls}`}>
                    <ShieldCheck className="h-3 w-3" />
                    {accessBadge.label}
                  </span>
                )}
                <span className="font-mono text-[10px] text-[#A3A3A3]">
                  ID: {task.id.slice(0, 8)}
                </span>
                {task.model_name && (
                  <span className="rounded-lg border border-[#525252]/60 bg-[#000000]/60 px-2 py-0.5 font-mono text-[10px] text-white">
                    {task.model_name}
                  </span>
                )}
              </div>
              {task.short_title && (
                <p className="text-sm font-semibold text-white">{task.short_title}</p>
              )}
              <p className={`text-sm font-medium ${task.short_title ? "text-xs text-[#A3A3A3]" : "text-white"}`}>
                {task.instruction}
              </p>
              {task.objective && (
                <p className="text-xs text-[#A3A3A3]">
                  <span className="font-semibold text-white">Goal:</span> {task.objective}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-4 text-[11px] text-[#A3A3A3]">
                {(task.current_url || task.target_url) && (
                  <span className="inline-flex items-center gap-1 font-mono text-[#3B82F6]">
                    <Globe className="h-3 w-3" />
                    <span className="max-w-md truncate">
                      {task.current_url || task.target_url}
                    </span>
                  </span>
                )}
                {typeof liveElapsedMs === "number" && (
                  <span className="inline-flex items-center gap-1 font-mono text-[#A3A3A3]">
                    <Clock className="h-3 w-3" />
                    Elapsed: {formatDuration(liveElapsedMs)} / {formatTimeoutLimit(configuredTimeoutMs)}
                  </span>
                )}
                {isRunning && typeof remainingMs === "number" && (
                  <span className="font-mono tabular-nums text-white">
                    Remaining: {formatDuration(remainingMs)}
                  </span>
                )}
                {task.status === "resuming" && (
                  <span className="font-mono text-[#93C5FD]">
                    Resuming execution &amp; re-verifying obstacles...
                  </span>
                )}
                {isNeedsUserAction && !isManual && (
                  <span className="font-mono text-[#FDE68A]">
                    Paused awaiting your action (browser session preserved)
                  </span>
                )}
                {isAwaitingDecision && (
                  <span className="font-mono text-[#93C5FD]">
                    Paused at discovery checkpoint (waiting for your choice)
                  </span>
                )}
                {isManual && (
                  <span className="font-mono text-[#C4B5FD]">
                    Paused for human takeover (won&apos;t terminate while waiting)
                  </span>
                )}
                {task.approval_wait_ms > 0 && (
                  <span className="font-mono tabular-nums text-[#FCD34D]">
                    Wait time: {formatDuration(task.approval_wait_ms)}
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {(isRunning || isWaitingApproval) && !isManual && !isTerminal && (
                <button
                  type="button"
                  onClick={onPause}
                  className="btn-warning px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap"
                >
                  <Pause className="h-3.5 w-3.5" />
                  Pause
                </button>
              )}
              {isPaused && hasLiveSession && !isManual && !isTerminal && (
                <button
                  type="button"
                  onClick={onResume}
                  className="btn-success px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap"
                >
                  <Play className="h-3.5 w-3.5" />
                  Resume
                </button>
              )}
              {(isRunning || isWaitingApproval || isPaused) && hasLiveSession && !isManual && !isTerminal && (
                <button
                  type="button"
                  onClick={onTakeover}
                  className="btn-warning px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap"
                >
                  <Hand className="h-3.5 w-3.5" />
                  Take Over
                </button>
              )}
              {isManual && hasLiveSession && !isTerminal && (
                <>
                  <button
                    type="button"
                    onClick={onOpenSessions}
                    className="btn-primary px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap"
                  >
                    Open Live Browser
                  </button>
                  <button
                    type="button"
                    onClick={onReturnControl}
                    className="btn-success px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap"
                  >
                    <Play className="h-3.5 w-3.5" />
                    Return Control
                  </button>
                </>
              )}
              {isInFlight && !isTerminal && (
                <button
                  type="button"
                  onClick={onCancel}
                  className="btn-destructive px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap"
                >
                  <Square className="h-3 w-3" />
                  Cancel
                </button>
              )}
              {(task.status === "completed" || task.status === "partial" || task.status === "needs_user_action") &&
                onContinueTask && (
                  <button
                    type="button"
                    disabled={continueBusy}
                    onClick={handleContinueClick}
                    className="btn-primary px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap disabled:opacity-50"
                  >
                    <CornerDownRight className="h-3.5 w-3.5" />
                    {continueBusy ? "Continuing..." : "Continue Task"}
                  </button>
                )}
              {task.assigned_tab && onFocusTaskTab && (
                <button
                  type="button"
                  onClick={() => onFocusTaskTab(task.id)}
                  className="btn-secondary px-3 py-1.5 text-xs font-semibold whitespace-nowrap"
                  title={`Assigned page ${task.assigned_tab.page_id || ""}`}
                >
                  <Layers className="h-3.5 w-3.5 text-[#93C5FD]" />
                  Tab #{(task.assigned_tab.tab_index ?? 0) + 1}
                  {task.assigned_tab.recovered_from_closed_tab ? " (Recovered)" : ""}
                </button>
              )}
              {!isRunning && !isWaitingApproval && !isAwaitingDecision && !isNeedsUserAction && (
                <button
                  type="button"
                  onClick={() => onRerun(task.id)}
                  className="btn-secondary px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Rerun Task
                </button>
              )}
            </div>
          </div>

          {task.attempt_number > 1 && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px] text-[#A3A3A3]">
              <span className="rounded-md border border-blue-500/40 bg-blue-500/10 px-2 py-0.5 font-mono text-blue-200">
                Attempt #{task.attempt_number}
              </span>
              {task.parent_task_id && (
                <span className="font-mono">
                  Linked from task {task.parent_task_id.slice(0, 8)} (prior attempt preserved)
                </span>
              )}
            </div>
          )}

          {task.error_message && (
            <div className="mt-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-200">
              {task.error_stage && (
                <span className="mr-1.5 font-mono uppercase text-rose-100">
                  [{task.error_stage}]
                </span>
              )}
              {task.error_message}
            </div>
          )}

          {task.auth_handoff && (
            <div className="mt-3 rounded-xl border border-amber-500/35 bg-[#000000]/60 px-4 py-3 text-xs space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-white">
                  {task.auth_handoff.kind === "third_party_google_sso"
                    ? `Third-Party Google Sign-In${task.auth_handoff.originating_host ? ` (${task.auth_handoff.originating_host})` : ""}`
                    : "Google Workspace OAuth Handoff"}
                </span>
                <span className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] uppercase text-amber-200">
                  {String(task.auth_handoff.status || "awaiting_user").replace(/_/g, " ")}
                </span>
              </div>
              {task.auth_handoff.reason && (
                <p className="text-[#D4D4D4]">{task.auth_handoff.reason}</p>
              )}
              {Array.isArray(task.auth_handoff.verification_evidence) &&
                task.auth_handoff.verification_evidence.length > 0 && (
                  <p className="font-mono text-[10px] text-[#A3A3A3]">
                    Verification: {task.auth_handoff.verification_evidence.join(" · ")}
                  </p>
                )}
            </div>
          )}

          {accessNotice &&
            accessNotice.action_required &&
            accessNotice.action_required !== "none" && (
              <div className="mt-3 rounded-xl border border-blue-500/35 bg-[#000000]/60 px-4 py-3 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-white">
                    {accessNotice.action_required === "third_party_google_sso"
                      ? `Third-Party Google Sign-In Required${accessNotice.originating_host ? ` (${accessNotice.originating_host})` : ""}`
                      : accessNotice.action_required === "google_oauth_handoff"
                        ? `Google Workspace OAuth Required${accessNotice.google_service?.name ? ` (${accessNotice.google_service.name})` : ""}`
                        : accessNotice.action_required === "rate_limit_wait"
                          ? "Rate Limit Recovery Active"
                          : accessNotice.action_required === "human_takeover"
                            ? "Manual Verification Required"
                            : "Website Access Restricted"}
                  </span>
                  <span className="rounded-md border border-[#525252]/60 px-2 py-0.5 font-mono text-[10px] text-[#A3A3A3]">
                    {accessNotice.restriction_kind}
                  </span>
                </div>
                <p className="text-[#A3A3A3] leading-relaxed">{accessNotice.message}</p>
                {accessNotice.google_service?.recommendedScopes?.length > 0 && (
                  <p className="font-mono text-[10px] text-[#93C5FD]">
                    Minimal read-only scopes: {accessNotice.google_service.recommendedScopes.join(", ")}
                  </p>
                )}
                {(accessNotice.action_required === "google_oauth_handoff" ||
                  accessNotice.action_required === "third_party_google_sso") &&
                  onStartGoogleHandoff && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={handoffBusy}
                        onClick={() =>
                          handleGoogleOAuthHandoff(
                            accessNotice.action_required === "third_party_google_sso"
                              ? "third_party_google_sso"
                              : "workspace_oauth",
                            accessNotice.google_service?.recommendedScopes || []
                          )
                        }
                        className="btn-primary px-3.5 py-1.5 text-xs font-semibold disabled:opacity-50"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        {handoffBusy
                          ? "Launching..."
                          : accessNotice.action_required === "third_party_google_sso"
                            ? "Take Over Edge Browser to Sign In"
                            : "Authorize Workspace API"}
                      </button>
                      {accessNotice.action_required === "google_oauth_handoff" &&
                        accessNotice.oauth_setup_required && (
                          <span className="text-[11px] text-[#A3A3A3]">
                            Separate from Firebase login and Gemini API key. Requires local Google Workspace OAuth consent.
                          </span>
                        )}
                    </div>
                  )}
                {handoffStatus && (
                  <p className="text-[11px] text-[#D4D4D4]">{handoffStatus}</p>
                )}
              </div>
            )}

          {task.research_stats && (task.research_mode === "single_item" || task.research_mode === "multi_item" || task.research_stats.discovered > 0 || task.research_stats.total_saved > 0) && (
            <div className="mt-4 border-t border-[#525252]/40 pt-3.5">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                  Live Research Progress ({task.research_mode || "research"})
                </p>
                {Array.isArray(task.requested_fields) && task.requested_fields.length > 0 && (
                  <p className="truncate font-mono text-[10px] text-[#A3A3A3]">
                    Fields: {task.requested_fields.join(", ")}
                  </p>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
                {[
                  ["Discovered", task.research_stats.discovered, "text-[#93C5FD]"],
                  ["Inspected", task.research_stats.inspected, "text-white"],
                  ["Verified", task.research_stats.verified, "text-[#6EE7B7]"],
                  ["Unavailable", task.research_stats.unavailable, "text-[#FDA4AF]"],
                  ["Skipped", task.research_stats.skipped, "text-[#A3A3A3]"],
                  ["Pages Visited", task.research_stats.pages_visited, "text-[#C4B5FD]"],
                ].map(([label, val, color]) => (
                  <div
                    key={label}
                    className="rounded-xl border border-[#525252]/40 bg-[#000000]/40 px-3 py-2"
                  >
                    <p className="text-[9px] uppercase tracking-wider text-[#A3A3A3]">{label}</p>
                    <p className={`font-mono text-sm font-semibold ${color}`}>{val ?? 0}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(pendingIntervention || (isNeedsUserAction && !isManual)) && (() => {
            const pi = pendingIntervention || {
              obstacle_kind: "navigation_interrupted",
              title: "Human Intervention Required",
              explanation:
                "Autonomous execution paused because this task needs your guidance before continuing.",
              unfinished_action: "Resume interrupted step",
              completed_summary: [],
              remaining_summary: [],
              available_actions: ["retry", "stop_task"],
              recommended_action: "retry",
            };
            const available = Array.isArray(pi.available_actions) && pi.available_actions.length > 0
              ? pi.available_actions
              : ["retry", "stop_task"];
            const ACTION_META = {
              take_over_browser: {
                label: "Take Over Browser",
                cls: "btn-primary",
              },
              continue_automatically: {
                label: "Continue Automatically",
                cls: "btn-success",
              },
              retry: {
                label: "Retry Step",
                cls: "btn-secondary",
              },
              finish_partial: {
                label: "Finish with Partial Results",
                cls: "btn-warning",
              },
              stop_task: {
                label: "Stop Task",
                cls: "btn-destructive",
              },
            };
            return (
              <div
                data-testid="human-intervention-panel"
                className="mt-4 rounded-xl border border-[#F59E0B]/50 bg-[#000000]/65 p-4 space-y-3.5 shadow-[0_0_24px_rgba(245,158,11,0.12)]"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1 rounded-md border border-[#F59E0B]/50 bg-[#F59E0B]/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[#FDE68A]">
                        <AlertTriangle className="h-3 w-3" />
                        {String(pi.obstacle_kind || "obstacle").replace(/_/g, " ")}
                      </span>
                      <span className="text-[10px] font-mono text-[#A3A3A3]">
                        Waiting for your action
                      </span>
                    </div>
                    <h3 className="text-sm font-semibold text-white">{pi.title}</h3>
                  </div>
                  {pi.target_url && (
                    <span className="max-w-xs truncate rounded-md border border-[#525252]/50 bg-[#000000]/60 px-2 py-0.5 font-mono text-[10px] text-[#93C5FD]">
                      {pi.target_url}
                    </span>
                  )}
                </div>

                <p className="text-xs leading-relaxed text-[#E5E5E5]">{pi.explanation}</p>

                {pi.unfinished_action && (
                  <div className="rounded-lg border border-[#525252]/50 bg-[#000000]/50 px-3 py-2 text-xs">
                    <span className="font-semibold text-[#FCD34D]">Unfinished step: </span>
                    <span className="text-white">{pi.unfinished_action}</span>
                  </div>
                )}

                {((Array.isArray(pi.completed_summary) && pi.completed_summary.length > 0) ||
                  (Array.isArray(pi.remaining_summary) && pi.remaining_summary.length > 0)) && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3">
                      <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                        Completed So Far
                      </p>
                      {Array.isArray(pi.completed_summary) && pi.completed_summary.length > 0 ? (
                        <ul className="space-y-1 text-[11px] text-white">
                          {pi.completed_summary.map((line, i) => (
                            <li key={i}>• {line}</li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-[11px] text-[#A3A3A3]">
                          Browser navigated cleanly before obstacle.
                        </p>
                      )}
                    </div>
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
                      <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                        Remaining Work
                      </p>
                      {Array.isArray(pi.remaining_summary) && pi.remaining_summary.length > 0 ? (
                        <ul className="space-y-1 text-[11px] text-white">
                          {pi.remaining_summary.map((line, i) => (
                            <li key={i}>• {line}</li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-[11px] text-[#A3A3A3]">
                          Resume remaining plan after obstacle clears.
                        </p>
                      )}
                    </div>
                  </div>
                )}

                <div className="space-y-2.5 pt-1">
                  <input
                    type="text"
                    value={interventionNote}
                    onChange={(e) => setInterventionNote(e.target.value)}
                    disabled={interventionSubmitting}
                    maxLength={1000}
                    placeholder="Optional note for the agent when resuming (e.g., solved captcha, use next field)..."
                    className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/70 px-3 py-2 text-xs text-white placeholder-[#A3A3A3]/60 outline-none focus:border-[#3B82F6]"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    {available.map((act) => {
                      const meta = ACTION_META[act] || { label: act.replace(/_/g, " "), cls: "btn-secondary" };
                      const isRecommended = pi.recommended_action === act;
                      return (
                        <button
                          key={act}
                          type="button"
                          disabled={interventionSubmitting}
                          onClick={() =>
                            onInterventionAction && onInterventionAction(act, interventionNote.trim())
                          }
                          className={`${meta.cls} px-3.5 py-2 text-xs font-semibold whitespace-nowrap disabled:opacity-50 ${
                            isRecommended ? "ring-1 ring-white/40" : ""
                          }`}
                        >
                          {meta.label}
                          {isRecommended ? " (Recommended)" : ""}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })()}

          {pendingDecision && (
            <div
              data-testid="discovery-decision-panel"
              className="mt-4 rounded-xl border border-[#525252]/60 bg-[#000000]/40 p-4 space-y-3.5 shadow-lg"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-white">
                    {pendingDecision.title}
                  </h3>
                  <p className="mt-0.5 text-xs text-[#A3A3A3]">
                    {pendingDecision.message}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums text-xs text-[#A3A3A3]">
                  <span className="text-[#93C5FD]">
                    {pendingDecision.discovered_count} discovered
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{pendingDecision.pending_count} pending</span>
                  <span aria-hidden="true">·</span>
                  <span>{pendingDecision.processed_count} processed</span>
                  <span aria-hidden="true">·</span>
                  <span className="text-[#6EE7B7]">
                    {pendingDecision.verified_count} verified
                  </span>
                </div>
              </div>

              {Array.isArray(pendingDecision.candidate_preview) &&
                pendingDecision.candidate_preview.length > 0 && (
                  <div className="max-h-44 overflow-y-auto divide-y divide-[#525252]/30 border-y border-[#525252]/40">
                    {pendingDecision.candidate_preview.map((cand) => (
                      <div
                        key={cand.id || cand.url}
                        className="flex items-center justify-between gap-3 py-2 text-xs"
                      >
                        <span className="truncate font-medium text-white">
                          {cand.name}
                        </span>
                        <span className="shrink-0 truncate max-w-[260px] font-mono text-[11px] text-[#A3A3A3]">
                          {cand.url}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={decisionSubmitting}
                  onClick={() => onDecision && onDecision("continue_searching")}
                  className="btn-secondary px-4 py-2 text-xs font-semibold whitespace-nowrap"
                >
                  Continue Searching
                </button>
                <button
                  type="button"
                  disabled={decisionSubmitting}
                  onClick={() => onDecision && onDecision("process_discovered")}
                  className="btn-primary px-4 py-2 text-xs font-semibold whitespace-nowrap"
                >
                  Process Discovered Products
                </button>
                <button
                  type="button"
                  disabled={decisionSubmitting}
                  onClick={() => onDecision && onDecision("finish_with_current")}
                  className="btn-success px-4 py-2 text-xs font-semibold whitespace-nowrap"
                >
                  Finish With Current Results
                </button>
              </div>
            </div>
          )}

          {Array.isArray(task.plan) && task.plan.length > 0 && (
            <div className="mt-4 border-t border-[#525252]/40 pt-3.5">
              <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                Execution Plan
              </p>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {task.plan.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center gap-2 rounded-xl border border-[#525252]/40 bg-[#000000]/40 px-3 py-2 text-xs text-white"
                  >
                    {item.status === "completed" ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-[#10B981]" />
                    ) : !isTerminal && item.status === "in_progress" ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#3B82F6]" />
                    ) : item.status === "failed" ? (
                      <XCircle className="h-4 w-4 shrink-0 text-[#F43F5E]" />
                    ) : (
                      <Circle className="h-4 w-4 shrink-0 text-[#525252]" />
                    )}
                    <span className="truncate">{item.label}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </GlowCard>
      )}

      {task && (taskShotsMeta?.screenshots?.length > 0 || steps.some((s) => s.screenshot_path)) && (() => {
        const items = taskShotsMeta?.screenshots || [];
        const totalShots = items.length || steps.filter((s) => s.screenshot_path).length;
        const syncedShots = items.filter((i) => i.cloud_status === "synced").length;
        const quotaShots = items.filter((i) => i.cloud_status === "quota_exceeded");
        const failedShots = items.filter((i) => i.cloud_status === "failed");
        const pendingShots = items.filter((i) => i.cloud_status === "pending").length;
        const uploadingShots = items.filter((i) => i.cloud_status === "uploading").length;
        const localOnlyShots = items.filter((i) => i.cloud_status === "local_only").length;
        const totalChunks = items.reduce((acc, i) => acc + (i.cloud_chunk_count || 0), 0);
        const allSynced =
          totalShots > 0 &&
          syncedShots === totalShots &&
          failedShots.length === 0 &&
          quotaShots.length === 0;
        const hasIssue = failedShots.length > 0 || quotaShots.length > 0 || isDailyQuotaPaused;
        const resetLabel = effectiveQueueState?.resume_after
          ? new Date(effectiveQueueState.resume_after).toLocaleString()
          : "midnight Pacific";

        return (
          <GlowCard className="px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                {hasIssue ? (
                  <CloudOff className={`h-4 w-4 ${isDailyQuotaPaused || quotaShots.length > 0 ? "text-amber-400" : "text-rose-400"}`} />
                ) : (
                  <Cloud className={`h-4 w-4 ${allSynced ? "text-emerald-400" : "text-[#93C5FD]"}`} />
                )}
                <span className="font-semibold text-white">Cloud Screenshot Storage</span>
                <span className="font-mono text-[11px] text-[#A3A3A3]">
                  {syncedShots}/{totalShots} synced
                  {totalChunks > 0 ? ` (${totalChunks} chunk${totalChunks === 1 ? "" : "s"})` : ""}
                </span>
                {uploadingShots > 0 && (
                  <span className="font-mono text-[11px] text-sky-300">
                    • {uploadingShots} uploading
                  </span>
                )}
                {pendingShots > 0 && (
                  <span className="font-mono text-[11px] text-indigo-300">
                    • {pendingShots} pending
                  </span>
                )}
                {localOnlyShots > 0 && (
                  <span className="font-mono text-[11px] text-[#D4D4D4]">
                    • {localOnlyShots} locally saved
                  </span>
                )}
                {quotaShots.length > 0 && (
                  <span className="font-mono text-[11px] text-amber-300">
                    • {quotaShots.length} quota exceeded
                  </span>
                )}
                {failedShots.length > 0 && (
                  <span className="font-mono text-[11px] text-rose-300">
                    • {failedShots.length} failed
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {isDailyQuotaPaused && (
                  <button
                    type="button"
                    disabled={shotSyncBusy}
                    onClick={() => handleSyncTaskScreenshots(true)}
                    className="btn-secondary px-3 py-1 text-[11px] font-medium disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${shotSyncBusy ? "animate-spin" : ""}`} />
                    {shotSyncBusy ? "Checking..." : "Check Quota"}
                  </button>
                )}
                {(!allSynced || !taskShotsMeta?.firebase_session_active) && !isDailyQuotaPaused && (
                  <button
                    type="button"
                    disabled={shotSyncBusy}
                    onClick={() => handleSyncTaskScreenshots(false)}
                    className="btn-secondary px-3 py-1 text-[11px] font-medium disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${shotSyncBusy ? "animate-spin" : ""}`} />
                    {shotSyncBusy
                      ? "Syncing..."
                      : failedShots.length > 0 || quotaShots.length > 0
                        ? "Retry Failed Sync"
                        : "Sync to Firestore"}
                  </button>
                )}
              </div>
            </div>
            {isDailyQuotaPaused && (
              <p className="mt-1.5 text-[11px] text-amber-300">
                Cloud synchronization paused — Firestore daily quota exhausted. All screenshots are safely retained locally. (Resets after {resetLabel})
              </p>
            )}
            {!isDailyQuotaPaused && shotSyncError && (
              <p className="mt-1.5 text-[11px] text-rose-300">{shotSyncError}</p>
            )}
            {!isDailyQuotaPaused && !shotSyncError && failedShots.length > 0 && failedShots[0]?.cloud_error && (
              <p className="mt-1.5 text-[11px] text-rose-300">
                Last error: {failedShots[0].cloud_error}
              </p>
            )}
            {shotSyncMessage && (
              <p className="mt-1.5 text-[11px] text-emerald-300">{shotSyncMessage}</p>
            )}
          </GlowCard>
        );
      })()}

      <Timeline steps={steps} />

      {task && (
        <ReportPanel
          taskId={task.id}
          reportJson={task.report_json}
          reports={reports}
          extractedRecords={task.extracted_records}
          verification={task.verification}
          interventionHistory={task.intervention_history}
          onReportsGenerated={onReportsGenerated}
        />
      )}

      {task && Array.isArray(task.logs) && task.logs.length > 0 && (
        <GlowCard className="p-4">
          <details>
            <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wider text-[#A3A3A3] hover:text-white transition">
              Task Logs ({task.logs.length})
            </summary>
            <pre className="mt-2.5 max-h-56 overflow-auto rounded-xl border border-[#525252]/40 bg-[#000000]/60 p-3 font-mono text-[10px] leading-relaxed text-[#A3A3A3]">
              {task.logs.join("\n")}
            </pre>
          </details>
        </GlowCard>
      )}

      {task && showsPlaybackButton && (
        <GlowCard className="p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-white">
              <PlayCircle className="h-4 w-4 text-[#3B82F6]" />
              Video Playback Verification
            </h3>
            {onRunPlaybackCheck && (
              <button
                type="button"
                disabled={playbackBusy}
                onClick={handleVerifyPlaybackClick}
                className="btn-secondary !px-3 !py-1 text-xs disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${playbackBusy ? "animate-spin" : ""}`} />
                {playbackBusy ? "Verifying..." : "Verify Playback"}
              </button>
            )}
          </div>
          {task.playback_diagnostics ? (
            <div className="space-y-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase ${
                    task.playback_diagnostics.verified
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                      : task.playback_diagnostics.status === "buffering"
                        ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                        : "border-rose-500/40 bg-rose-500/15 text-rose-200"
                  }`}
                >
                  {task.playback_diagnostics.status}
                </span>
                <span className="font-mono text-[11px] text-[#A3A3A3]">
                  Advanced {Number(task.playback_diagnostics.advance_seconds || 0).toFixed(2)}s ·
                  Recoveries: {task.playback_diagnostics.recovery_attempts || 0}
                  {task.playback_diagnostics.gpu_renderer
                    ? ` · GPU: ${String(task.playback_diagnostics.gpu_renderer).slice(0, 42)}`
                    : ""}
                </span>
              </div>
              <p className="text-white">{task.playback_diagnostics.summary}</p>
              {Array.isArray(task.playback_diagnostics.failed_requests) &&
                task.playback_diagnostics.failed_requests.length > 0 && (
                  <p className="font-mono text-[10px] text-rose-300">
                    Failed media/API requests: {task.playback_diagnostics.failed_requests.length} (e.g.{" "}
                    {task.playback_diagnostics.failed_requests[0].origin_path} —{" "}
                    {task.playback_diagnostics.failed_requests[0].error})
                  </p>
                )}
              {Array.isArray(task.playback_diagnostics.console_errors) &&
                task.playback_diagnostics.console_errors.length > 0 && (
                  <p className="font-mono text-[10px] text-amber-300 truncate">
                    Console error: {task.playback_diagnostics.console_errors[0]}
                  </p>
                )}
            </div>
          ) : (
            <p className="text-[11px] text-[#A3A3A3]">
              No playback verification recorded yet. Click Verify Playback while this tab is open to measure real currentTime advancement and capture media diagnostics.
            </p>
          )}
        </GlowCard>
      )}

      {task &&
        Array.isArray(task.additional_instructions) &&
        task.additional_instructions.length > 0 && (
          <GlowCard className="p-4">
            <p className="mb-2.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#93C5FD]">
              <MessageSquarePlus className="h-3.5 w-3.5" />
              Additional Instructions Queue ({task.additional_instructions.length})
            </p>
            <div className="space-y-2">
              {task.additional_instructions.map((item, idx) => {
                const stMeta =
                  INSTRUCTION_STATUS_META[item.status || "applied"] ||
                  INSTRUCTION_STATUS_META.received;
                return (
                  <div
                    key={item.id || idx}
                    className="space-y-1 rounded-xl border border-[#525252]/40 bg-[#000000]/50 px-3.5 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-white">
                        {item.text}
                      </p>
                      <div className="flex shrink-0 items-center gap-2">
                        <span
                          className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase ${stMeta.cls}`}
                        >
                          {stMeta.label}
                        </span>
                        <span className="font-mono text-[10px] text-[#A3A3A3]">
                          {item.created_at ? new Date(item.created_at).toLocaleTimeString() : ""}
                        </span>
                      </div>
                    </div>
                    {item.status_note && (
                      <p className="text-[11px] text-[#A3A3A3]">{item.status_note}</p>
                    )}
                    {item.blocked_reason && (
                      <p className="text-[11px] text-amber-300">
                        Waiting reason: {item.blocked_reason}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </GlowCard>
        )}

      {canAcceptAdditional && (
        <GlowCard className="p-4" glow glowColor="rgba(59, 130, 246, 0.22)">
          <form onSubmit={handleSubmitExtraInstruction} className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="additional-instructions-input"
                className="flex items-center gap-1.5 text-xs font-semibold text-white"
              >
                <MessageSquarePlus className="h-4 w-4 text-[#3B82F6]" />
                Additional Instructions
              </label>
              <span className="text-[11px] text-[#A3A3A3]">
                {task.status === "completed" ||
                task.status === "partial" ||
                task.status === "blocked" ||
                task.status === "failed" ||
                task.status === "cancelled"
                  ? "Executes immediately in a linked continuation attempt preserving prior context"
                  : "Wakes the agent and executes immediately from any state"}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                id="additional-instructions-input"
                type="text"
                value={extraInstruction}
                onChange={(e) => setExtraInstruction(e.target.value)}
                disabled={extraSending}
                maxLength={2000}
                placeholder={
                  task.status === "completed" ||
                  task.status === "partial" ||
                  task.status === "blocked" ||
                  task.status === "failed" ||
                  task.status === "cancelled"
                    ? "Send a follow-up instruction to execute immediately..."
                    : "Type or speak an instruction — agent executes it immediately..."
                }
                className="min-w-0 flex-1 rounded-xl border border-[#525252]/60 bg-[#000000]/70 px-3.5 py-2 text-xs text-white placeholder-[#A3A3A3]/60 outline-none transition focus:border-[#3B82F6]"
              />
              <VoiceMicButton
                taskId={task.id}
                disabled={extraSending}
                onError={(msg) => {
                  setExtraFeedback("");
                  setExtraError(msg);
                }}
                onTranscript={(text, meta) => {
                  setExtraError("");
                  setExtraInstruction((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
                  const flagged = Boolean(meta?.intent?.needs_clarification);
                  setExtraFeedback(
                    flagged
                      ? "Voice transcribed — please review the flagged words before clicking Send."
                      : `Voice ready (${meta?.detected_language || "detected"}). Review and click Send.`
                  );
                }}
              />
              <button
                type="submit"
                disabled={extraSending || !extraInstruction.trim()}
                className="btn-primary px-4 py-2 text-xs font-semibold whitespace-nowrap disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {extraSending
                  ? "Executing..."
                  : isRunning
                    ? "Send Now"
                    : "Send & Execute"}
              </button>
            </div>
            {extraError && (
              <p className="text-xs text-rose-300">{extraError}</p>
            )}
            {extraFeedback && (
              <p className="text-xs text-emerald-300">{extraFeedback}</p>
            )}
          </form>
        </GlowCard>
      )}

    </div>
  );
}
