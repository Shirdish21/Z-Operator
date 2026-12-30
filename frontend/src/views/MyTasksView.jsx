import React, { useEffect, useState } from "react";
import {
  Search,
  Trash2,
  ExternalLink,
  RotateCcw,
  RefreshCw,
  Square,
  MessageSquareText,
  Copy,
  Check,
  X,
} from "lucide-react";
import GlowCard from "../components/GlowCard.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import { BrowserTypeBadge } from "../components/BrowserSelector.jsx";
import { apiFetch } from "../api.js";

function deriveShortTitleFallback(instruction) {
  const cleaned = String(instruction || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Untitled Task";
  const words = cleaned.split(/\s+/);
  let title = words.slice(0, 6).join(" ");
  if (title.length > 48) {
    title = title.slice(0, 48).replace(/\s+\S*$/, "").trim();
  }
  return title.length < cleaned.length ? `${title}...` : title;
}

const STATUS_OPTIONS = [
  "all",
  "planning",
  "running",
  "waiting_for_approval",
  "awaiting_decision",
  "needs_user_action",
  "paused",
  "completed",
  "partial",
  "blocked",
  "failed",
  "cancelled",
];

export default function MyTasksView({ onOpenTask, onRerunTask, onTaskDeleted }) {
  const [tasks, setTasks] = useState([]);
  const [statusFilter, setStatusFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [promptModalTask, setPromptModalTask] = useState(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  useEffect(() => {
    if (!promptModalTask) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        setPromptModalTask(null);
        setCopiedPrompt(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [promptModalTask]);

  const handleCopyPrompt = async (text) => {
    try {
      await navigator.clipboard.writeText(String(text || ""));
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 2000);
    } catch {
      // Clipboard fallback
      const ta = document.createElement("textarea");
      ta.value = String(text || "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        setCopiedPrompt(true);
        setTimeout(() => setCopiedPrompt(false), 2000);
      } catch {
        // Ignore clipboard failure
      }
      document.body.removeChild(ta);
    }
  };

  const load = async () => {
    setError("");
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (statusFilter !== "all") params.set("status", statusFilter);
      if (query.trim()) params.set("q", query.trim());
      const data = await apiFetch(`/api/tasks?${params.toString()}`);
      setTasks(data || []);
    } catch (err) {
      setError(err.message || "Failed to load tasks.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [statusFilter]);

  const handleDelete = async (taskId) => {
    try {
      await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" });
      setTasks((prev) => prev.filter((t) => t.id !== taskId));
      if (typeof onTaskDeleted === "function") {
        void onTaskDeleted(taskId);
      }
    } catch (err) {
      setError(err.message || "Delete failed.");
    }
  };

  const handleCancel = async (taskId) => {
    try {
      await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" });
      await load();
    } catch (err) {
      setError(err.message || "Cancel failed.");
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-white">My Tasks</h2>
          <p className="text-xs text-[#A3A3A3]">
            Search, filter, inspect, rerun, cancel, or delete your isolated browser automation tasks.
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          className="btn-secondary px-3.5 py-1.5 text-xs font-semibold"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </button>
      </div>

      <GlowCard className="p-4">
        <div className="flex flex-wrap items-center gap-3">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              load();
            }}
            className="relative flex-1 min-w-[220px]"
          >
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#A3A3A3]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search instructions or URLs..."
              className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 py-2 pl-9 pr-3 text-xs text-white placeholder-[#A3A3A3]/50 outline-none transition focus:border-[#3B82F6]"
            />
          </form>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2 text-xs text-white outline-none focus:border-[#3B82F6]"
          >
            {STATUS_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {s === "all" ? "All Statuses" : s.replace(/_/g, " ")}
              </option>
            ))}
          </select>
        </div>
      </GlowCard>

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      <GlowCard className="overflow-hidden">
        {tasks.length === 0 ? (
          <div className="py-12 text-center text-xs text-[#A3A3A3]">
            No matching tasks found.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#525252]/40 bg-[#262626] text-[10px] uppercase tracking-wider text-[#A3A3A3]">
                <tr>
                  <th className="px-4 py-3">Task</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Target / Final URL</th>
                  <th className="px-4 py-3">Records</th>
                  <th className="px-4 py-3">Created</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#525252]/20">
                {tasks.map((t) => {
                  const active = [
                    "planning",
                    "running",
                    "waiting_for_approval",
                    "awaiting_decision",
                    "needs_user_action",
                    "paused",
                    "resuming",
                  ].includes(t.status);
                  return (
                    <tr key={t.id} className="hover:bg-[#525252]/20 transition-colors">
                      <td className="max-w-[300px] px-4 py-3">
                        <button
                          type="button"
                          onClick={() => onOpenTask(t.id)}
                          className="block max-w-full truncate text-left font-semibold text-white hover:text-[#3B82F6] transition"
                          title={t.short_title || deriveShortTitleFallback(t.instruction)}
                        >
                          {t.short_title || deriveShortTitleFallback(t.instruction)}
                        </button>
                        <div className="mt-1.5 flex items-center gap-2">
                          <span className="text-[10px] font-medium uppercase tracking-wider text-[#A3A3A3]">
                            User Input
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setCopiedPrompt(false);
                              setPromptModalTask(t);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#525252]/60 bg-[#000000]/60 px-2 py-0.5 text-[10px] font-medium text-[#A3A3A3] transition hover:border-[#3B82F6]/60 hover:text-white"
                          >
                            <MessageSquareText className="h-3 w-3" />
                            View Prompt
                          </button>
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex flex-col items-start gap-1">
                          <StatusBadge status={t.status} />
                          <BrowserTypeBadge browserType={t.browser_type || "managed"} compact />
                        </div>
                      </td>
                      <td className="max-w-[220px] truncate px-4 py-3 font-mono text-[11px] text-[#A3A3A3]">
                        {t.current_url || t.target_url || "—"}
                      </td>
                      <td className="px-4 py-3 font-mono text-white">
                        {t.extracted_records?.length ?? 0}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap text-[#A3A3A3]">
                        {new Date(t.created_at).toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onOpenTask(t.id)}
                            className="rounded-lg border border-[#525252]/50 bg-[#000000]/40 p-1.5 text-[#A3A3A3] transition hover:border-[#3B82F6]/60 hover:text-white"
                            title="Open in workspace"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </button>
                          {active ? (
                            <button
                              type="button"
                              onClick={() => handleCancel(t.id)}
                              className="btn-destructive p-1.5 text-xs"
                              title="Cancel task"
                            >
                              <Square className="h-3.5 w-3.5" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onRerunTask(t.id)}
                              className="btn-important p-1.5 text-xs"
                              title="Rerun task live"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDelete(t.id)}
                            className="rounded-lg border border-[#525252]/50 bg-[#000000]/40 p-1.5 text-[#A3A3A3] transition hover:border-rose-500/50 hover:text-rose-300"
                            title="Delete task"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </GlowCard>

      {promptModalTask && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
          onClick={() => {
            setPromptModalTask(null);
            setCopiedPrompt(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="user-input-modal-title"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-2xl border border-[#525252]/60 bg-[#262626] p-5 shadow-2xl"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                  User Input
                </p>
                <h3
                  id="user-input-modal-title"
                  className="truncate text-sm font-semibold text-white"
                >
                  {promptModalTask.short_title || deriveShortTitleFallback(promptModalTask.instruction)}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPromptModalTask(null);
                  setCopiedPrompt(false);
                }}
                aria-label="Close popup"
                className="rounded-lg p-1 text-[#A3A3A3] transition hover:bg-[#525252]/40 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-[#525252]/50 bg-[#000000]/70 p-3.5 text-xs leading-relaxed text-white">
              {promptModalTask.instruction}
            </div>

            {Array.isArray(promptModalTask.additional_instructions) &&
              promptModalTask.additional_instructions.length > 0 && (
                <div className="mt-3 space-y-1.5">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                    Additional Instructions ({promptModalTask.additional_instructions.length})
                  </p>
                  <div className="max-h-36 space-y-1.5 overflow-y-auto">
                    {promptModalTask.additional_instructions.map((item) => (
                      <div
                        key={item.id}
                        className="rounded-xl border border-[#525252]/40 bg-[#000000]/50 px-3 py-2 text-xs text-white"
                      >
                        <p className="whitespace-pre-wrap break-words">{item.text}</p>
                        <p className="mt-1 font-mono text-[10px] text-[#A3A3A3]">
                          {new Date(item.created_at).toLocaleString()}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => handleCopyPrompt(promptModalTask.instruction)}
                className="btn-primary px-3.5 py-1.5 text-xs font-semibold"
              >
                {copiedPrompt ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copy
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPromptModalTask(null);
                  setCopiedPrompt(false);
                }}
                className="btn-secondary px-3.5 py-1.5 text-xs font-semibold"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

