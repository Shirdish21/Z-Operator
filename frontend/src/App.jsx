import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  LayoutDashboard,
  Terminal,
  ListChecks,
  History,
  ShieldAlert,
  FileSpreadsheet,
  Monitor,
  Plug,
  Settings,
  LogOut,
  Menu,
  X,
  Wrench,
  User,
  HardDriveDownload,
} from "lucide-react";
import { onAuthStateChanged } from "firebase/auth";
import { apiFetch, buildTaskWsUrl, getAuthToken, setAuthToken, clearAuthToken } from "./api.js";
import { auth, signInWithGoogle, signOutFirebase } from "./firebase.js";
import {
  deleteIntegrationFromCloud,
  deleteTaskFromCloud,
  hydrateAndSyncUserData,
  syncApprovalToCloud,
  syncIntegrationToCloud,
  syncReportsToCloud,
  syncSettingsToCloud,
  syncTaskToCloud,
} from "./cloudSync.js";
import AuthGate from "./components/AuthGate.jsx";
import UserProfileModal from "./components/UserProfileModal.jsx";
import ApprovalModal from "./components/ApprovalModal.jsx";
import DashboardView from "./views/DashboardView.jsx";
import WorkspaceView from "./views/WorkspaceView.jsx";
import MyTasksView from "./views/MyTasksView.jsx";
import HistoryView from "./views/HistoryView.jsx";
import ApprovalCenterView from "./views/ApprovalCenterView.jsx";
import ReportsView from "./views/ReportsView.jsx";
import DownloadsView from "./views/DownloadsView.jsx";
import SessionsView from "./views/SessionsView.jsx";
import IntegrationsView from "./views/IntegrationsView.jsx";
import SettingsView from "./views/SettingsView.jsx";

const NAV_ITEMS = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
  { id: "workspace", label: "Execution Workspace", icon: Terminal },
  { id: "tasks", label: "My Tasks", icon: ListChecks },
  { id: "history", label: "History & Replay", icon: History },
  { id: "approvals", label: "Approvals", icon: ShieldAlert },
  { id: "reports", label: "Reports", icon: FileSpreadsheet },
  { id: "downloads", label: "Downloads", icon: HardDriveDownload },
  { id: "sessions", label: "Browser Sessions", icon: Monitor },
  { id: "integrations", label: "Integrations", icon: Plug },
  { id: "settings", label: "Settings", icon: Settings },
];

const TERMINAL_STATUSES = new Set(["completed", "partial", "blocked", "failed", "cancelled"]);

export default function App() {
  const [user, setUser] = useState(null);
  const [firebaseUser, setFirebaseUser] = useState(null);
  const [cloudSyncStatus, setCloudSyncStatus] = useState("local_only");
  const [authChecking, setAuthChecking] = useState(true);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [activeView, setActiveView] = useState("dashboard");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [activeTask, setActiveTask] = useState(null);
  const [steps, setSteps] = useState([]);
  const [taskReports, setTaskReports] = useState([]);
  const [pendingApproval, setPendingApproval] = useState(null);
  const [pendingApprovalStep, setPendingApprovalStep] = useState(null);
  const [approvalSubmitting, setApprovalSubmitting] = useState(false);
  const [decisionSubmitting, setDecisionSubmitting] = useState(false);
  const [interventionSubmitting, setInterventionSubmitting] = useState(false);
  const [isSubmittingTask, setIsSubmittingTask] = useState(false);
  const [workspaceError, setWorkspaceError] = useState("");
  const [accessNotice, setAccessNotice] = useState(null);
  const [preferredSessionId, setPreferredSessionId] = useState(null);
  const [screenshotSyncSummary, setScreenshotSyncSummary] = useState(null);
  const wsRef = useRef(null);
  const wsReconnectTimerRef = useRef(null);
  const wsReconnectAttemptRef = useRef(0);
  const wsManualCloseRef = useRef(false);
  const activeTaskIdRef = useRef(null);
  const activeTaskStatusRef = useRef(null);
  const firebaseUidRef = useRef(null);
  const isManualAuthRef = useRef(false);

  useEffect(() => {
    firebaseUidRef.current = firebaseUser?.uid || null;
  }, [firebaseUser]);

  useEffect(() => {
    activeTaskIdRef.current = activeTask?.id || null;
    activeTaskStatusRef.current = activeTask?.status || null;
  }, [activeTask?.id, activeTask?.status]);

  const resetAccountWorkspaceState = useCallback(() => {
    wsManualCloseRef.current = true;
    if (wsReconnectTimerRef.current) {
      clearTimeout(wsReconnectTimerRef.current);
      wsReconnectTimerRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // Ignore close errors
      }
      wsRef.current = null;
    }
    setActiveTask(null);
    setSteps([]);
    setAccessNotice(null);
    setTaskReports([]);
    setPendingApproval(null);
    setPendingApprovalStep(null);
    setPreferredSessionId(null);
    setScreenshotSyncSummary(null);
    setWorkspaceError("");
  }, []);

  const pushTaskSnapshotToCloud = useCallback(async (taskId) => {
    const uid = firebaseUidRef.current;
    if (!uid || !taskId) return;
    try {
      const detail = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}`);
      if (detail) {
        await syncTaskToCloud(uid, detail);
      }
    } catch {
      // Non-fatal background cloud sync
    }
  }, []);

  const closeSocket = useCallback(() => {
    wsManualCloseRef.current = true;
    if (wsReconnectTimerRef.current) {
      clearTimeout(wsReconnectTimerRef.current);
      wsReconnectTimerRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // Ignore close errors
      }
      wsRef.current = null;
    }
  }, []);

  const connectWebSocket = useCallback(
    (taskId, isReconnect = false) => {
      closeSocket();
      const token = getAuthToken();
      if (!taskId || !token) return;

      wsManualCloseRef.current = false;
      const ws = new WebSocket(buildTaskWsUrl(taskId));
      wsRef.current = ws;

      ws.onopen = () => {
        wsReconnectAttemptRef.current = 0;
        ws.send(JSON.stringify({ type: "auth", token }));
        if (isReconnect) {
          ws.send(JSON.stringify({ type: "sync_state" }));
        }
      };

      ws.onclose = (evt) => {
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        if (wsManualCloseRef.current) return;
        if (evt.code === 4001 || evt.code === 4003) return;
        const st = activeTaskStatusRef.current;
        if (["completed", "partial", "blocked", "failed", "cancelled"].includes(st || "")) return;
        if (activeTaskIdRef.current !== taskId) return;
        const attempt = wsReconnectAttemptRef.current;
        wsReconnectAttemptRef.current = Math.min(attempt + 1, 6);
        const delayMs = Math.min(15_000, 1_000 * Math.pow(2, attempt));
        wsReconnectTimerRef.current = setTimeout(() => {
          wsReconnectTimerRef.current = null;
          if (!wsManualCloseRef.current && activeTaskIdRef.current === taskId) {
            connectWebSocket(taskId, true);
          }
        }, delayMs);
      };

      const syncTaskFromServer = async () => {
        try {
          const detail = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}`);
          setActiveTask(detail);
          if (Array.isArray(detail.steps)) setSteps(detail.steps);
          if (Array.isArray(detail.reports)) setTaskReports(detail.reports);
        } catch {
          // Ignore transient sync fetch errors
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "task_status") {
            if (msg.task) {
              setActiveTask(msg.task);
            } else {
              setActiveTask((prev) =>
                prev
                  ? {
                      ...prev,
                      status: msg.status ?? prev.status,
                      current_url: msg.current_url ?? prev.current_url,
                      plan: msg.plan ?? prev.plan,
                      manual_takeover:
                        msg.manual_takeover !== undefined
                          ? msg.manual_takeover
                          : prev.manual_takeover,
                      session_id:
                        msg.session_id !== undefined ? msg.session_id : prev.session_id,
                      research_mode: msg.research_mode ?? prev.research_mode,
                      research_stats: msg.research_stats ?? prev.research_stats,
                      pending_decision:
                        msg.pending_decision !== undefined
                          ? msg.pending_decision
                          : prev.pending_decision,
                      pending_intervention:
                        msg.pending_intervention !== undefined
                          ? msg.pending_intervention
                          : prev.pending_intervention,
                      intervention_history:
                        msg.intervention_history !== undefined
                          ? msg.intervention_history
                          : prev.intervention_history,
                      verification:
                        msg.verification !== undefined ? msg.verification : prev.verification,
                    }
                  : prev
              );
            }
          } else if (msg.type === "intervention_required") {
            setPendingApproval(null);
            setPendingApprovalStep(null);
            if (msg.task) {
              setActiveTask(msg.task);
            } else {
              setActiveTask((prev) =>
                prev
                  ? {
                      ...prev,
                      status: "needs_user_action",
                      pending_intervention: msg.intervention ?? prev.pending_intervention,
                      intervention_history:
                        msg.intervention_history ?? prev.intervention_history,
                    }
                  : prev
              );
            }
            void pushTaskSnapshotToCloud(taskId);
          } else if (msg.type === "intervention_resolved") {
            if (msg.task) {
              setActiveTask(msg.task);
            } else {
              setActiveTask((prev) =>
                prev
                  ? {
                      ...prev,
                      status: msg.status ?? "resuming",
                      pending_intervention: null,
                      intervention_history:
                        msg.intervention_history ?? prev.intervention_history,
                    }
                  : prev
              );
            }
          } else if (msg.type === "step_update" && msg.step) {
            setSteps((prev) => {
              const next = [...prev];
              const idx = next.findIndex((s) => s.step_index === msg.step.step_index);
              if (idx >= 0) next[idx] = msg.step;
              else next.push(msg.step);
              next.sort((a, b) => a.step_index - b.step_index);
              return next;
            });
          } else if (msg.type === "approval_created") {
            setPendingApproval(msg.approval || null);
            setPendingApprovalStep(msg.step || null);
            if (msg.approval && firebaseUidRef.current) {
              void syncApprovalToCloud(firebaseUidRef.current, msg.approval);
            }
          } else if (msg.type === "approval_logged" || msg.type === "approval_updated") {
            if (msg.approval && firebaseUidRef.current) {
              void syncApprovalToCloud(firebaseUidRef.current, msg.approval);
            }
          } else if (msg.type === "additional_instruction") {
            if (msg.task) {
              setActiveTask(msg.task);
            } else if (Array.isArray(msg.additional_instructions)) {
              setActiveTask((prev) =>
                prev ? { ...prev, additional_instructions: msg.additional_instructions } : prev
              );
            }
            // Conserve Firestore write quota: only snapshot on terminal instruction states
            const itemStatus = msg.item?.status;
            if (itemStatus === "applied" || itemStatus === "blocked") {
              void pushTaskSnapshotToCloud(taskId);
            }
          } else if (msg.type === "screenshot_sync_status" && msg.summary) {
            setScreenshotSyncSummary(msg.summary);
          } else if (msg.type === "instruction_ack") {
            if (msg.task) {
              setActiveTask(msg.task);
            }
          } else if (msg.type === "task_tab_updated" && msg.assigned_tab) {
            setActiveTask((prev) =>
              prev && prev.id === (msg.task_id || taskId)
                ? { ...prev, assigned_tab: msg.assigned_tab, session_id: msg.session_id ?? prev.session_id }
                : prev
            );
          } else if (msg.type === "playback_diagnostics" && msg.diagnostics) {
            setActiveTask((prev) =>
              prev && prev.id === (msg.task_id || taskId)
                ? { ...prev, playback_diagnostics: msg.diagnostics }
                : prev
            );
          } else if (msg.type === "access_event") {
            setAccessNotice({
              method: msg.method || "playwright",
              restriction_kind: msg.restriction_kind || "none",
              message: msg.message || "",
              url: msg.url || null,
              google_service: msg.google_service || null,
              action_required: msg.action_required || "none",
              oauth_setup_required: Boolean(msg.oauth_setup_required),
              timestamp: msg.timestamp || new Date().toISOString(),
            });
          } else if (msg.type === "approval_required" && msg.step) {
            setPendingApprovalStep(msg.step);
          } else if (msg.type === "task_complete") {
            if (msg.task) {
              setActiveTask(msg.task);
            } else {
              setActiveTask((prev) =>
                prev
                  ? {
                      ...prev,
                      status: msg.status || "completed",
                      report_json: msg.report ?? prev.report_json,
                      verification: msg.verification ?? prev.verification,
                      session_id: null,
                      pending_decision: null,
                      pending_intervention: null,
                    }
                  : prev
              );
            }
            if (Array.isArray(msg.reports)) setTaskReports(msg.reports);
            setPendingApproval(null);
            setPendingApprovalStep(null);
            if (!msg.task || !Array.isArray(msg.reports)) {
              void syncTaskFromServer();
            }
            void pushTaskSnapshotToCloud(taskId);
          } else if (msg.type === "task_failed") {
            if (msg.task) {
              setActiveTask(msg.task);
            } else {
              setActiveTask((prev) =>
                prev
                  ? {
                      ...prev,
                      status: "failed",
                      error_message: msg.error ?? prev.error_message,
                      report_json: msg.report ?? prev.report_json,
                      session_id: null,
                      pending_decision: null,
                    }
                  : prev
              );
            }
            if (Array.isArray(msg.reports)) setTaskReports(msg.reports);
            if (msg.error) setWorkspaceError(msg.error);
            setPendingApproval(null);
            setPendingApprovalStep(null);
            if (!msg.task) void syncTaskFromServer();
            void pushTaskSnapshotToCloud(taskId);
          } else if (msg.type === "task_cancelled") {
            if (msg.task) {
              setActiveTask(msg.task);
            } else {
              setActiveTask((prev) =>
                prev
                  ? {
                      ...prev,
                      status: "cancelled",
                      session_id: null,
                      pending_decision: null,
                    }
                  : prev
              );
            }
            if (Array.isArray(msg.reports)) setTaskReports(msg.reports);
            setPendingApproval(null);
            setPendingApprovalStep(null);
            void pushTaskSnapshotToCloud(taskId);
          }
        } catch {
          // Ignore malformed WS payloads
        }
      };
    },
    [closeSocket, pushTaskSnapshotToCloud]
  );

  useEffect(() => () => closeSocket(), [closeSocket]);

  // Lightweight fallback sync while active task is non-terminal
  useEffect(() => {
    if (!user || !activeTask?.id || TERMINAL_STATUSES.has(activeTask.status)) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const detail = await apiFetch(`/api/tasks/${encodeURIComponent(activeTask.id)}`);
        if (cancelled || !detail) return;
        setActiveTask(detail);
        if (Array.isArray(detail.steps)) setSteps(detail.steps);
        if (Array.isArray(detail.reports)) setTaskReports(detail.reports);
        if (TERMINAL_STATUSES.has(detail.status)) {
          setPendingApproval(null);
          setPendingApprovalStep(null);
          if (firebaseUidRef.current) {
            void syncTaskToCloud(firebaseUidRef.current, detail);
          }
        }
      } catch {
        // Ignore transient poll errors
      }
    };
    const timer = setInterval(poll, 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [user, activeTask?.id, activeTask?.status]);

  const loadLatestAccountTask = useCallback(
    async (isCancelled = () => false) => {
      try {
        const taskList = await apiFetch("/api/tasks");
        if (isCancelled()) return;
        if (Array.isArray(taskList) && taskList.length > 0) {
          const latestTask = taskList[0];
          const detail = await apiFetch(`/api/tasks/${encodeURIComponent(latestTask.id)}`);
          if (!isCancelled() && detail) {
            setActiveTask(detail);
            setSteps(Array.isArray(detail.steps) ? detail.steps : []);
            setTaskReports(Array.isArray(detail.reports) ? detail.reports : []);
            if (!TERMINAL_STATUSES.has(detail.status)) {
              connectWebSocket(detail.id);
            }
          }
        } else {
          setActiveTask(null);
          setSteps([]);
          setTaskReports([]);
        }
      } catch {
        // Non-fatal task hydration
      }
    },
    [connectWebSocket]
  );

  // Restore session from persistent Firebase Auth (Google Cloud Sync) or localStorage token on mount
  useEffect(() => {
    let cancelled = false;
    let initialResolved = false;

    const finishChecking = () => {
      if (!cancelled && !initialResolved) {
        initialResolved = true;
        setAuthChecking(false);
      }
    };

    const restoreLocalSession = async () => {
      const token = getAuthToken();
      if (!token) {
        finishChecking();
        return;
      }
      try {
        const data = await apiFetch("/api/auth/me");
        if (cancelled) return;
        if (data?.user) {
          resetAccountWorkspaceState();
          setUser(data.user);
          setCloudSyncStatus("local_only");
          await loadLatestAccountTask(() => cancelled);
        } else {
          clearAuthToken();
          setUser(null);
        }
      } catch {
        if (!cancelled) {
          clearAuthToken();
          setUser(null);
        }
      } finally {
        finishChecking();
      }
    };

    const unsubscribe = onAuthStateChanged(auth, async (fbUser) => {
      if (cancelled) return;
      if (isManualAuthRef.current) {
        finishChecking();
        return;
      }
      if (fbUser && fbUser.emailVerified) {
        try {
          const idToken = await fbUser.getIdToken();
          const data = await apiFetch("/api/auth/firebase-sync", {
            method: "POST",
            headers: { Authorization: `Bearer ${idToken}` },
          });
          if (cancelled || !data?.user) {
            finishChecking();
            return;
          }
          setAuthToken(data.token);
          resetAccountWorkspaceState();
          setFirebaseUser(fbUser);
          setUser(data.user);
          setCloudSyncStatus("syncing");
          finishChecking();
          try {
            const syncRes = await hydrateAndSyncUserData(fbUser, data.user.id);
            if (!cancelled) {
              setCloudSyncStatus(syncRes.status === "synced" ? "synced" : "local_only");
            }
          } catch {
            if (!cancelled) setCloudSyncStatus("error");
          }
          if (!cancelled) {
            await loadLatestAccountTask(() => cancelled);
          }
          return;
        } catch {
          if (!cancelled) {
            setFirebaseUser(null);
          }
        }
      }
      await restoreLocalSession();
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [loadLatestAccountTask, resetAccountWorkspaceState]);

  const handleAuthenticated = async (authedUser, token, fbUser = null) => {
    isManualAuthRef.current = true;
    try {
      resetAccountWorkspaceState();
      setAuthToken(token);
      setFirebaseUser(fbUser || null);
      setUser(authedUser);
      setActiveView("dashboard");

      if (fbUser && fbUser.emailVerified) {
        setCloudSyncStatus("syncing");
        try {
          const syncRes = await hydrateAndSyncUserData(fbUser, authedUser.id);
          setCloudSyncStatus(syncRes.status === "synced" ? "synced" : "local_only");
        } catch {
          setCloudSyncStatus("error");
        }
      } else {
        setCloudSyncStatus("local_only");
      }

      await loadLatestAccountTask();
    } finally {
      isManualAuthRef.current = false;
    }
  };

  const handleSignOut = async () => {
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } catch {
      // Ignore logout failure
    }
    try {
      await signOutFirebase();
    } catch {
      // Ignore Firebase sign-out error
    }
    resetAccountWorkspaceState();
    clearAuthToken();
    setFirebaseUser(null);
    setCloudSyncStatus("local_only");
    setUser(null);
  };

  const openTaskInWorkspace = async (taskId) => {
    setWorkspaceError("");
    setActiveView("workspace");
    setMobileMenuOpen(false);
    try {
      const detail = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}`);
      setActiveTask(detail);
      setSteps(detail.steps || []);
      setTaskReports(detail.reports || []);
      const pending = (detail.approvals || []).find((a) => a.status === "pending");
      if (detail.status === "waiting_for_approval" && pending) {
        setPendingApproval(pending);
        setPendingApprovalStep(
          (detail.steps || []).find((s) => s.step_index === pending.step_index) || null
        );
      } else {
        setPendingApproval(null);
        setPendingApprovalStep(null);
      }
      connectWebSocket(taskId);
    } catch (err) {
      setWorkspaceError(err.message || "Failed to load task.");
    }
  };

  const handleRunTask = async (instruction, targetUrl, browserOptions = {}) => {
    setWorkspaceError("");
    setIsSubmittingTask(true);
    setPendingApproval(null);
    setPendingApprovalStep(null);
    setTaskReports([]);
    setSteps([]);
    try {
      const task = await apiFetch("/api/tasks", {
        method: "POST",
        body: {
          instruction,
          target_url: targetUrl,
          browser_type: browserOptions?.browser_type || "managed",
          browser_profile_id: browserOptions?.browser_profile_id || null,
          use_dedicated_edge_fallback: Boolean(browserOptions?.use_dedicated_edge_fallback),
        },
      });
      setActiveTask(task);
      setActiveView("workspace");
      connectWebSocket(task.id);
      if (firebaseUidRef.current) {
        void syncTaskToCloud(firebaseUidRef.current, task);
      }
    } catch (err) {
      setWorkspaceError(err.message || "Failed to start task.");
    } finally {
      setIsSubmittingTask(false);
    }
  };

  const handleRerunTask = async (taskId, overrides = null) => {
    setWorkspaceError("");
    setPendingApproval(null);
    setPendingApprovalStep(null);
    setTaskReports([]);
    setSteps([]);
    setAccessNotice(null);
    try {
      const task = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/rerun`, {
        method: "POST",
        body: overrides || {},
      });
      setActiveTask(task);
      setActiveView("workspace");
      connectWebSocket(task.id);
      if (firebaseUidRef.current) {
        void syncTaskToCloud(firebaseUidRef.current, task);
      }
    } catch (err) {
      setWorkspaceError(err.message || "Failed to rerun task.");
    }
  };

  const handleApprovalDecision = async (decision, reason = null) => {
    if (!activeTask) return;
    setApprovalSubmitting(true);
    try {
      await apiFetch(`/api/tasks/${encodeURIComponent(activeTask.id)}/approve`, {
        method: "POST",
        body: { decision, reason },
      });
      setPendingApproval(null);
      setPendingApprovalStep(null);
    } catch (err) {
      setWorkspaceError(err.message || "Approval submission failed.");
    } finally {
      setApprovalSubmitting(false);
    }
  };

  const handleDiscoveryDecision = async (action) => {
    if (!activeTask) return;
    setWorkspaceError("");
    setDecisionSubmitting(true);
    try {
      const res = await apiFetch(`/api/tasks/${encodeURIComponent(activeTask.id)}/decision`, {
        method: "POST",
        body: { action },
      });
      if (res?.task) setActiveTask(res.task);
    } catch (err) {
      setWorkspaceError(err.message || "Failed to submit discovery decision.");
    } finally {
      setDecisionSubmitting(false);
    }
  };

  const handleInterventionAction = async (action, note = "") => {
    if (!activeTask) return;
    setWorkspaceError("");
    setInterventionSubmitting(true);
    try {
      const res = await apiFetch(`/api/tasks/${encodeURIComponent(activeTask.id)}/intervention`, {
        method: "POST",
        body: { action, note },
      });
      if (res?.rerun_task) {
        const rerun = res.rerun_task;
        setPendingApproval(null);
        setPendingApprovalStep(null);
        setTaskReports([]);
        setSteps([]);
        setAccessNotice(null);
        setActiveTask(rerun);
        connectWebSocket(rerun.id);
        if (firebaseUidRef.current) {
          void syncTaskToCloud(firebaseUidRef.current, rerun);
        }
        return;
      }
      if (res?.task) setActiveTask(res.task);
      if (action === "take_over_browser") {
        setPendingApproval(null);
        setPendingApprovalStep(null);
        setPreferredSessionId(res?.task?.session_id || activeTask.session_id || null);
        setActiveView("sessions");
      }
      if (firebaseUidRef.current && res?.task) {
        void syncTaskToCloud(firebaseUidRef.current, res.task);
      }
    } catch (err) {
      setWorkspaceError(err.message || `Intervention action ${action} failed.`);
    } finally {
      setInterventionSubmitting(false);
    }
  };

  const handleSendAdditionalInstruction = async (text, clientRequestId = null) => {
    if (!activeTask) return null;
    const reqId =
      clientRequestId ||
      (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    const res = await apiFetch(
      `/api/tasks/${encodeURIComponent(activeTask.id)}/additional-instructions`,
      {
        method: "POST",
        body: { instruction: text, client_request_id: reqId },
      }
    );
    if (res?.continued && res?.task) {
      setActiveTask(res.task);
      setSteps([]);
      setTaskReports([]);
      setWorkspaceError("");
      connectTaskSocket(res.task.id);
      if (firebaseUidRef.current) {
        void pushTaskSnapshotToCloud(res.task.id);
      }
    } else if (res?.task) {
      setActiveTask(res.task);
    } else if (Array.isArray(res?.additional_instructions)) {
      setActiveTask((prev) =>
        prev ? { ...prev, additional_instructions: res.additional_instructions } : prev
      );
    }
    return res;
  };

  const handleContinueTask = async (taskId, followUpText = "") => {
    setWorkspaceError("");
    const res = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/continue`, {
      method: "POST",
      body: followUpText ? { instruction: followUpText } : {},
    });
    if (res?.task) {
      setActiveTask(res.task);
      setSteps([]);
      setTaskReports([]);
      connectTaskSocket(res.task.id);
    }
    return res;
  };

  const handleFocusTaskTab = async (taskId) => {
    setWorkspaceError("");
    try {
      const res = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/focus-tab`, {
        method: "POST",
      });
      if (res?.assigned_tab) {
        setActiveTask((prev) =>
          prev && prev.id === taskId ? { ...prev, assigned_tab: res.assigned_tab } : prev
        );
      }
      if (res?.session_id) {
        setPreferredSessionId(res.session_id);
        setActiveView("sessions");
      }
    } catch (err) {
      setWorkspaceError(err?.message || "Task tab is no longer open.");
    }
  };

  const handleRunPlaybackCheck = async (taskId) => {
    setWorkspaceError("");
    const res = await apiFetch(
      `/api/tasks/${encodeURIComponent(taskId)}/playback-diagnostics`,
      { method: "POST", body: { window_ms: 5000 } }
    );
    if (res?.task) setActiveTask(res.task);
    else if (res?.playback_diagnostics) {
      setActiveTask((prev) =>
        prev && prev.id === taskId
          ? { ...prev, playback_diagnostics: res.playback_diagnostics }
          : prev
      );
    }
    return res;
  };

  const handleTaskAction = async (action) => {
    if (!activeTask) return;
    setWorkspaceError("");
    try {
      const res = await apiFetch(`/api/tasks/${encodeURIComponent(activeTask.id)}/${action}`, {
        method: "POST",
      });
      if (res?.task) setActiveTask(res.task);
      if (action === "return-control" && res?.resumed === false && res?.challenge) {
        setWorkspaceError(`Still paused for verification: ${res.challenge}`);
      }
      if (action === "takeover") {
        setPendingApproval(null);
        setPendingApprovalStep(null);
        setPreferredSessionId(res?.session_id || res?.task?.session_id || activeTask.session_id || null);
        setActiveView("sessions");
      }
    } catch (err) {
      setWorkspaceError(err.message || `Action ${action} failed.`);
    }
  };

  const handleTakeoverFromSessions = async (taskId) => {
    const res = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/takeover`, {
      method: "POST",
    });
    if (res?.task && activeTask?.id === taskId) {
      setActiveTask(res.task);
    }
    if (activeTask?.id === taskId) {
      setPendingApproval(null);
      setPendingApprovalStep(null);
    }
    if (res?.session_id) setPreferredSessionId(res.session_id);
  };

  if (authChecking) {
    return (
      <div className="relative flex min-h-screen items-center justify-center bg-[#000000] text-white">
        <div className="ambient-bg" />
        <div className="noise-overlay" />
        <div className="relative z-10 flex flex-col items-center gap-3">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[#525252]/60 bg-[#262626] text-white shadow-[0_0_25px_rgba(59,130,246,0.25)]">
            <Terminal className="h-6 w-6 animate-pulse text-[#3B82F6]" />
          </div>
          <p className="font-mono text-xs text-[#A3A3A3]">Restoring persistent account session...</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return <AuthGate onAuthenticated={handleAuthenticated} />;
  }

  return (
    <div className="relative flex min-h-screen bg-[#000000] text-white">
      <div className="ambient-bg" />
      <div className="noise-overlay" />

      {/* Sidebar (desktop) */}
      <aside className="relative z-20 hidden w-64 shrink-0 flex-col border-r border-[#525252]/40 bg-[#262626]/95 backdrop-blur-xl lg:flex">
        <div className="flex items-center gap-2.5 border-b border-[#525252]/40 px-5 py-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-[#525252]/60 bg-[#000000]/60 text-white shadow-[0_0_15px_rgba(59,130,246,0.2)]">
            <Terminal className="h-5 w-5 text-[#3B82F6]" />
          </div>
          <div>
            <h1 className="text-sm font-bold tracking-tight text-white">Z-Operator</h1>
            <p className="text-[10px] text-[#A3A3A3]">Autonomous Browser Agent</p>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveView(item.id)}
                className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium transition-all duration-150 ${
                  active
                    ? "border border-[#3B82F6]/50 bg-gradient-to-r from-[#3B82F6]/20 to-[#8B5CF6]/20 text-white shadow-[0_0_18px_rgba(59,130,246,0.2)]"
                    : "border border-transparent text-[#A3A3A3] hover:bg-[#525252]/30 hover:text-white"
                }`}
              >
                <Icon className={`h-4 w-4 shrink-0 ${active ? "text-[#3B82F6]" : "text-[#A3A3A3]"}`} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-[#525252]/40 p-3 space-y-2">
          <a
            href="/browser-test"
            className="flex items-center gap-2 rounded-xl border border-[#525252]/40 bg-[#000000]/40 px-3 py-2 text-[11px] text-[#A3A3A3] transition hover:border-[#3B82F6]/50 hover:text-white hover:shadow-[0_0_12px_rgba(59,130,246,0.15)]"
          >
            <Wrench className="h-3.5 w-3.5 text-[#A3A3A3]" />
            Chromium Diagnostic
          </a>
          <div className="flex items-center justify-between gap-1.5 px-2 py-1">
            <button
              type="button"
              onClick={() => setProfileModalOpen(true)}
              className="min-w-0 flex-1 text-left rounded-xl p-1.5 transition hover:bg-[#525252]/30"
              title="View profile & security"
            >
              <div className="flex items-center gap-1.5">
                <p className="truncate text-xs font-medium text-white">{user.display_name}</p>
                {user.email_verified && (
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" title="Email verified" />
                )}
              </div>
              <p className="truncate text-[10px] text-[#A3A3A3]">{user.email}</p>
            </button>
            <button
              type="button"
              onClick={() => setProfileModalOpen(true)}
              className="rounded-lg p-1.5 text-[#A3A3A3] transition hover:bg-[#525252]/40 hover:text-white"
              title="Account Profile"
            >
              <User className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="rounded-lg p-1.5 text-[#A3A3A3] transition hover:bg-rose-500/20 hover:text-rose-300"
              title="Sign out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/80 backdrop-blur-sm"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-50 flex w-64 flex-col border-r border-[#525252]/40 bg-[#262626] p-3 shadow-2xl">
            <div className="mb-3 flex items-center justify-between px-2">
              <span className="text-sm font-bold text-white">Z-Operator</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="rounded p-1 text-[#A3A3A3] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeView === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveView(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium transition ${
                      active
                        ? "border border-[#3B82F6]/50 bg-gradient-to-r from-[#3B82F6]/20 to-[#8B5CF6]/20 text-white shadow-[0_0_15px_rgba(59,130,246,0.2)]"
                        : "text-[#A3A3A3] hover:bg-[#525252]/30 hover:text-white"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <button
              type="button"
              onClick={handleSignOut}
              className="mt-3 btn-destructive py-2 text-xs font-semibold"
            >
              <LogOut className="h-4 w-4" />
              Sign Out
            </button>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="relative z-10 flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-[#525252]/40 bg-[#262626]/90 px-4 py-3 backdrop-blur-md lg:hidden">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="rounded-lg border border-[#525252]/60 p-1.5 text-white hover:bg-[#525252]/30"
            >
              <Menu className="h-5 w-5" />
            </button>
            <span className="text-sm font-bold text-white">Z-Operator</span>
          </div>
          <span className="truncate text-xs text-[#A3A3A3]">{user.display_name}</span>
        </header>

        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {activeView === "dashboard" && (
            <DashboardView
              onNavigate={setActiveView}
              onOpenTask={openTaskInWorkspace}
              cloudSyncStatus={cloudSyncStatus}
            />
          )}
          {activeView === "workspace" && (
            <WorkspaceView
              task={activeTask}
              steps={steps}
              reports={taskReports}
              isSubmitting={isSubmittingTask}
              decisionSubmitting={decisionSubmitting}
              interventionSubmitting={interventionSubmitting}
              errorMessage={workspaceError}
              onRunTask={handleRunTask}
              onPause={() => handleTaskAction("pause")}
              onResume={() => handleTaskAction("resume")}
              onCancel={() => handleTaskAction("cancel")}
              onTakeover={() => handleTaskAction("takeover")}
              onReturnControl={() => handleTaskAction("return-control")}
              onDecision={handleDiscoveryDecision}
              onInterventionAction={handleInterventionAction}
              onRerun={handleRerunTask}
              onOpenSessions={() => {
                setPreferredSessionId(activeTask?.session_id || null);
                setActiveView("sessions");
              }}
              onReportsGenerated={(created) => {
                setTaskReports(created || []);
                if (firebaseUidRef.current && Array.isArray(created) && created.length > 0) {
                  void syncReportsToCloud(firebaseUidRef.current, created);
                  if (activeTask?.id) {
                    void pushTaskSnapshotToCloud(activeTask.id);
                  }
                }
              }}
              onSendAdditionalInstruction={handleSendAdditionalInstruction}
              onContinueTask={handleContinueTask}
              onFocusTaskTab={handleFocusTaskTab}
              onRunPlaybackCheck={handleRunPlaybackCheck}
              accessNotice={accessNotice}
              cloudSyncStatus={cloudSyncStatus}
              screenshotSyncSummary={screenshotSyncSummary}
              onStartGoogleHandoff={async (opts) => {
                const isThirdPartySso =
                  opts?.kind === "third_party_google_sso" ||
                  activeTask?.auth_handoff?.kind === "third_party_google_sso" ||
                  activeTask?.pending_intervention?.obstacle_kind === "third_party_google_sso";
                if (isThirdPartySso) {
                  await handleTaskAction("takeover");
                  setPreferredSessionId(activeTask?.session_id || null);
                  setActiveView("sessions");
                  return {
                    mode: "third_party_google_sso",
                    message:
                      "Manual takeover enabled. Complete 'Continue with Google' in your persistent local Edge browser / Sessions view, then click Return Control.",
                  };
                }
                const scopes = Array.isArray(opts?.scopes) ? opts.scopes : [];
                try {
                  const res = await apiFetch("/api/google-oauth/start", {
                    method: "POST",
                    body: { scopes, open_in_system_browser: true },
                  });
                  return {
                    mode: "workspace_oauth",
                    opened: Boolean(res?.opened_in_system_browser),
                    authorization_url: res?.authorization_url || null,
                    message: res?.opened_in_system_browser
                      ? "Opened Google Workspace OAuth consent in your system browser. Authorize the requested scopes, then verify status in Integrations."
                      : "Google Workspace OAuth request created. Open the authorization URL or finish setup in Integrations.",
                  };
                } catch (err) {
                  setActiveView("integrations");
                  throw new Error(
                    err?.message ||
                      "Official Google Workspace OAuth is not configured or unavailable in this mode. Opened Integrations for setup."
                  );
                }
              }}
            />
          )}
          {activeView === "tasks" && (
            <MyTasksView
              onOpenTask={openTaskInWorkspace}
              onRerunTask={handleRerunTask}
              onTaskDeleted={(taskId) => {
                if (activeTask?.id === taskId) {
                  resetAccountWorkspaceState();
                }
                if (firebaseUidRef.current) {
                  void deleteTaskFromCloud(firebaseUidRef.current, taskId);
                }
              }}
            />
          )}
          {activeView === "history" && (
            <HistoryView onRerunTask={handleRerunTask} cloudSyncStatus={cloudSyncStatus} />
          )}
          {activeView === "approvals" && (
            <ApprovalCenterView onOpenTask={openTaskInWorkspace} />
          )}
          {activeView === "reports" && (
            <ReportsView onOpenTask={openTaskInWorkspace} />
          )}
          {activeView === "downloads" && (
            <DownloadsView onOpenTask={openTaskInWorkspace} />
          )}
          {activeView === "sessions" && (
            <SessionsView
              onOpenTask={openTaskInWorkspace}
              preferredSessionId={preferredSessionId}
              onTakeoverTask={handleTakeoverFromSessions}
            />
          )}
          {activeView === "integrations" && (
            <IntegrationsView
              onIntegrationSaved={(ig) => {
                if (firebaseUidRef.current) {
                  void syncIntegrationToCloud(firebaseUidRef.current, ig);
                }
              }}
              onIntegrationDeleted={(igId) => {
                if (firebaseUidRef.current) {
                  void deleteIntegrationFromCloud(firebaseUidRef.current, igId);
                }
              }}
            />
          )}
          {activeView === "settings" && (
            <SettingsView
              onSettingsSaved={(s) => {
                if (firebaseUidRef.current) {
                  void syncSettingsToCloud(firebaseUidRef.current, s);
                }
              }}
            />
          )}
        </main>
      </div>

      <ApprovalModal
        open={Boolean(pendingApproval || pendingApprovalStep)}
        approval={pendingApproval}
        step={pendingApprovalStep}
        submitting={approvalSubmitting}
        onApprove={() => handleApprovalDecision("approve")}
        onReject={(reason) => handleApprovalDecision("reject", reason)}
        onTakeover={() => handleTaskAction("takeover")}
      />

      {profileModalOpen && (
        <UserProfileModal
          user={user}
          onClose={() => setProfileModalOpen(false)}
          onUserUpdated={(updated) => setUser(updated)}
        />
      )}
    </div>
  );
}
