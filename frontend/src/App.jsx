import React, { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import TaskInput from "./components/TaskInput.jsx";
import Timeline from "./components/Timeline.jsx";
import ApprovalModal from "./components/ApprovalModal.jsx";
import TaskHistory from "./components/TaskHistory.jsx";
import ReportPanel from "./components/ReportPanel.jsx";
import GlowCard from "./components/GlowCard.jsx";

const STATUS_STYLES = {
  idle: "text-gray-400 border-white/10 bg-white/[0.04]",
  running: "text-[#00E5FF] border-[#00E5FF]/40 bg-[#00E5FF]/10",
  paused: "text-[#A855F7] border-[#A855F7]/40 bg-[#A855F7]/15",
  completed: "text-emerald-300 border-emerald-500/40 bg-emerald-500/15",
  partial: "text-amber-300 border-amber-500/40 bg-amber-500/15",
  failed: "text-rose-300 border-rose-500/40 bg-rose-500/15",
};

function formatElapsed(seconds) {
  const safe = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatClock(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function computeFinalElapsedSec(task, stepList) {
  if (!task) return 0;
  if (typeof task.elapsed_ms === "number" && task.elapsed_ms >= 0) {
    return Math.round(task.elapsed_ms / 1000);
  }
  const startMs = task.created_at ? new Date(task.created_at).getTime() : NaN;
  if (Number.isNaN(startMs)) return 0;
  let endMs = task.completed_at ? new Date(task.completed_at).getTime() : NaN;
  if (Number.isNaN(endMs) && Array.isArray(stepList) && stepList.length > 0) {
    const lastTs = stepList[stepList.length - 1]?.timestamp;
    if (lastTs) endMs = new Date(lastTs).getTime();
  }
  if (Number.isNaN(endMs)) return 0;
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}

export default function App() {
  const [tasks, setTasks] = useState([]);
  const [activeTask, setActiveTask] = useState(null);
  const [steps, setSteps] = useState([]);
  const [report, setReport] = useState(null);
  const [pendingApproval, setPendingApproval] = useState(null);
  const [toastError, setToastError] = useState(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [wsConnected, setWsConnected] = useState(false);

  const wsRef = useRef(null);
  const retryCountRef = useRef(0);
  const retryTimerRef = useRef(null);
  const activeTaskIdRef = useRef(null);
  const manuallyClosedRef = useRef(false);

  const fetchTasks = useCallback(async () => {
    try {
      const res = await fetch("/api/tasks");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setTasks(Array.isArray(data) ? data : []);
    } catch (err) {
      setToastError(`Unable to load tasks: ${err.message}`);
    }
  }, []);

  useEffect(() => {
    fetchTasks();
  }, [fetchTasks]);

  // Elapsed timer: live while running/paused, computed accurately for finished tasks
  useEffect(() => {
    if (!activeTask) {
      setElapsedSec(0);
      return;
    }
    if (activeTask.status !== "running" && activeTask.status !== "paused") {
      setElapsedSec(computeFinalElapsedSec(activeTask, steps));
      return;
    }
    const startedAt = activeTask.created_at ? new Date(activeTask.created_at).getTime() : Date.now();
    const waitOffsetSec = Math.round((activeTask.approval_wait_ms || 0) / 1000);
    const tick = () => {
      const total = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      setElapsedSec(Math.max(0, total - waitOffsetSec));
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [activeTask, steps]);

  // Auto-dismiss error toast after 8s
  useEffect(() => {
    if (!toastError) return;
    const t = setTimeout(() => setToastError(null), 8000);
    return () => clearTimeout(t);
  }, [toastError]);

  const closeSocket = useCallback(() => {
    manuallyClosedRef.current = true;
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setWsConnected(false);
  }, []);

  const upsertStep = useCallback((incoming) => {
    if (!incoming) return;
    setSteps((prev) => {
      const idx = prev.findIndex((s) => s.step_index === incoming.step_index);
      if (idx === -1) {
        return [...prev, incoming].sort((a, b) => a.step_index - b.step_index);
      }
      const next = [...prev];
      next[idx] = { ...next[idx], ...incoming };
      return next;
    });
  }, []);

  const connectWebSocket = useCallback(
    (taskId) => {
      closeSocket();
      manuallyClosedRef.current = false;
      activeTaskIdRef.current = taskId;

      const openSocket = () => {
        if (manuallyClosedRef.current || activeTaskIdRef.current !== taskId) return;
        const ws = new WebSocket(`ws://localhost:8000/ws/tasks/${taskId}`);
        wsRef.current = ws;

        ws.onopen = () => {
          retryCountRef.current = 0;
          setWsConnected(true);
        };

        ws.onmessage = (event) => {
          let payload;
          try {
            payload = JSON.parse(event.data);
          } catch {
            return;
          }

          if (payload.type === "step_update" && payload.step) {
            upsertStep(payload.step);
          } else if (payload.type === "approval_required" && payload.step) {
            upsertStep(payload.step);
            setPendingApproval(payload.step);
            setActiveTask((prev) => (prev ? { ...prev, status: "paused" } : prev));
          } else if (payload.type === "task_complete") {
            setPendingApproval(null);
            setReport(payload.report ?? null);
            const finalStatus = payload.status || "completed";
            setActiveTask((prev) =>
              prev ? { ...prev, status: finalStatus, report_json: payload.report, completed_at: new Date().toISOString() } : prev
            );
            fetchTasks();
          } else if (payload.type === "task_failed") {
            setPendingApproval(null);
            if (payload.report) setReport(payload.report);
            setToastError(payload.error || "Task execution failed.");
            setActiveTask((prev) => (prev ? { ...prev, status: "failed", report_json: payload.report ?? prev.report_json, completed_at: new Date().toISOString() } : prev));
            fetchTasks();
          }
        };

        ws.onclose = () => {
          setWsConnected(false);
          if (manuallyClosedRef.current || activeTaskIdRef.current !== taskId) return;
          if (retryCountRef.current < 3) {
            retryCountRef.current += 1;
            retryTimerRef.current = setTimeout(openSocket, 1000);
          }
        };

        ws.onerror = () => {
          ws.close();
        };
      };

      openSocket();
    },
    [closeSocket, fetchTasks, upsertStep]
  );

  useEffect(() => () => closeSocket(), [closeSocket]);

  const handleExecute = async (instruction) => {
    setToastError(null);
    setReport(null);
    setSteps([]);
    setPendingApproval(null);
    setElapsedSec(0);

    try {
      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `HTTP ${res.status}`);
      }
      const created = await res.json();
      setActiveTask(created);
      setTasks((prev) => [created, ...prev.filter((t) => t.id !== created.id)]);
      connectWebSocket(created.id);
    } catch (err) {
      setToastError(`Could not start task: ${err.message}`);
    }
  };

  const handleSelectTask = async (taskId) => {
    setToastError(null);
    setPendingApproval(null);
    try {
      const res = await fetch(`/api/tasks/${taskId}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const detail = await res.json();
      setActiveTask(detail);
      setSteps(Array.isArray(detail.steps) ? detail.steps : []);
      setReport(detail.report_json || null);
      setElapsedSec(computeFinalElapsedSec(detail, detail.steps));

      const pausedStep = (detail.steps || []).find((s) => s.status === "paused");
      if (detail.status === "paused" && pausedStep) {
        setPendingApproval(pausedStep);
      }

      if (detail.status === "running" || detail.status === "paused") {
        connectWebSocket(detail.id);
      } else {
        closeSocket();
      }
    } catch (err) {
      setToastError(`Could not load task: ${err.message}`);
    }
  };

  const handleApprovalDecided = (decision) => {
    if (pendingApproval) {
      upsertStep({
        ...pendingApproval,
        status: decision === "approve" ? "approved" : "rejected",
      });
    }
    setPendingApproval(null);
    setActiveTask((prev) => (prev ? { ...prev, status: "running" } : prev));
  };

  const isBusy =
    activeTask?.status === "running" || activeTask?.status === "paused";
  const statusKey = activeTask?.status || "idle";

  return (
    <div className="relative min-h-screen bg-[#0A0A0F] text-[#E5E7EB]">
      <div className="ambient-bg" />
      <div className="noise-overlay" />

      <div className="relative z-10 flex min-h-screen flex-col lg:flex-row">
        {/* LEFT SIDEBAR (280px) */}
        <aside className="flex w-full shrink-0 flex-col border-b border-white/[0.08] bg-[#0A0A0F]/80 p-4 backdrop-blur-md lg:h-screen lg:w-[280px] lg:border-b-0 lg:border-r lg:sticky lg:top-0">
          <div className="mb-5 flex items-center gap-3 px-1">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-br from-[#00E5FF] to-[#A855F7] text-sm font-black text-[#0A0A0F] shadow-[0_0_20px_rgba(0,229,255,0.4)]">
              Z
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight text-white">Z-Operator</h1>
              <p className="text-[10px] uppercase tracking-[0.16em] text-cyan-300/70">
                Browser Agent Console
              </p>
            </div>
          </div>

          <TaskHistory
            tasks={tasks}
            activeTaskId={activeTask?.id}
            onSelect={handleSelectTask}
            onRefresh={fetchTasks}
          />
        </aside>

        {/* MAIN CENTER (flex-1) */}
        <main className="flex min-w-0 flex-1 flex-col gap-5 p-5 lg:p-6">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-white">
                Autonomous Execution Workspace
              </h2>
              <p className="text-xs text-gray-500">
                Powered by Gemini 3.8 Flash + Playwright with human-in-the-loop approvals.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setPanelOpen((v) => !v)}
              className="rounded-lg border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-gray-300 transition hover:border-cyan-400/40 hover:text-cyan-300"
            >
              {panelOpen ? "Hide Telemetry" : "Show Telemetry"}
            </button>
          </div>

          <TaskInput onExecute={handleExecute} isBusy={isBusy} />

          <Timeline steps={steps} />

          {report && <ReportPanel reportJson={report} />}
        </main>

        {/* RIGHT PANEL (320px, collapsible) */}
        <AnimatePresence initial={false}>
          {panelOpen && (
            <motion.aside
              initial={{ width: 0, opacity: 0 }}
              animate={{ width: 320, opacity: 1 }}
              exit={{ width: 0, opacity: 0 }}
              transition={{ duration: 0.22 }}
              className="w-full shrink-0 overflow-hidden border-t border-white/[0.08] bg-[#0A0A0F]/80 backdrop-blur-md lg:h-screen lg:border-l lg:border-t-0 lg:sticky lg:top-0"
            >
              <div className="flex w-full flex-col gap-4 p-5 lg:w-[320px]">
                <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-gray-400">
                  Live Status Summary
                </h3>

                <GlowCard className="space-y-4 p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-gray-400">Task Status</span>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold capitalize ${
                        STATUS_STYLES[statusKey] || STATUS_STYLES.idle
                      }`}
                    >
                      {statusKey}
                    </span>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs text-gray-400">Step Count</span>
                    <span className="font-mono text-sm font-semibold text-white">
                      {steps.length}
                    </span>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs text-gray-400">Elapsed Time</span>
                    <span className="font-mono text-sm font-semibold text-cyan-300">
                      {formatElapsed(elapsedSec)}
                    </span>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs text-gray-400">Approval Wait</span>
                    <span className="font-mono text-xs text-purple-300">
                      {formatElapsed(Math.round((activeTask?.approval_wait_ms || 0) / 1000))}
                    </span>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs text-gray-400">Model</span>
                    <span className="font-mono text-[11px] text-gray-200">
                      {activeTask?.model_name || "gemini-3.8-flash"}
                    </span>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs text-gray-400">Started</span>
                    <span className="font-mono text-[11px] text-gray-400">
                      {formatClock(activeTask?.created_at)}
                    </span>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs text-gray-400">Completed</span>
                    <span className="font-mono text-[11px] text-gray-400">
                      {formatClock(activeTask?.completed_at)}
                    </span>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs text-gray-400">WebSocket</span>
                    <span
                      className={`text-xs font-medium ${
                        wsConnected ? "text-emerald-300" : "text-gray-500"
                      }`}
                    >
                      {wsConnected ? "Connected" : "Idle"}
                    </span>
                  </div>
                </GlowCard>

                <GlowCard className="space-y-2 p-4">
                  <div className="flex items-center gap-2 text-xs font-semibold text-purple-300">
                    <span className="h-2 w-2 rounded-full bg-[#A855F7]" />
                    <span>Manual Takeover</span>
                  </div>
                  <p className="text-xs leading-relaxed text-gray-400">
                    Consequential actions (submit, confirm, delete, pay) automatically pause
                    execution and open the approval modal so you can inspect the screenshot
                    and approve or reject with guidance.
                  </p>
                </GlowCard>

                {activeTask && (
                  <GlowCard className="space-y-2 p-4">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                      Active Task ID
                    </div>
                    <div className="break-all font-mono text-[11px] text-gray-300">
                      {activeTask.id}
                    </div>
                  </GlowCard>
                )}
              </div>
            </motion.aside>
          )}
        </AnimatePresence>
      </div>

      {/* Human-in-the-loop Approval Modal */}
      <ApprovalModal
        step={pendingApproval}
        taskId={activeTask?.id}
        onDecided={handleApprovalDecided}
      />

      {/* Error Toast */}
      <AnimatePresence>
        {toastError && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 20 }}
            className="fixed bottom-5 right-5 z-50 flex max-w-md items-start gap-3 rounded-xl border border-rose-500/40 bg-[#1a0d12]/95 px-4 py-3 text-xs text-rose-200 shadow-2xl backdrop-blur-md"
          >
            <div className="flex-1 leading-relaxed">{toastError}</div>
            <button
              type="button"
              onClick={() => setToastError(null)}
              className="text-rose-300/80 hover:text-white"
              aria-label="Dismiss error"
            >
              ✕
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
