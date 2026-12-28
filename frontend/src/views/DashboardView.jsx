import React, { useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  XCircle,
  ShieldAlert,
  Monitor,
  FileSpreadsheet,
  ArrowRight,
  Database,
  RefreshCw,
} from "lucide-react";
import GlowCard from "../components/GlowCard.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import { apiFetch } from "../api.js";

export default function DashboardView({ onNavigate, onOpenTask, cloudSyncStatus = "local_only" }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = async () => {
    setError("");
    setLoading(true);
    try {
      const res = await apiFetch("/api/dashboard");
      setData(res);
    } catch (err) {
      setError(err.message || "Failed to load dashboard.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    const id = setInterval(load, 8000);
    return () => clearInterval(id);
  }, []);

  const counts = data?.counts || {};
  const stats = [
    { label: "Total Tasks", value: counts.total_tasks ?? 0, icon: Activity, color: "text-blue-400" },
    { label: "Active / Running", value: counts.running_tasks ?? 0, icon: RefreshCw, color: "text-violet-400" },
    {
      label: "Needs Action",
      value: counts.needs_user_action_tasks ?? 0,
      icon: ShieldAlert,
      color: "text-amber-300",
    },
    { label: "Completed", value: counts.completed_tasks ?? 0, icon: CheckCircle2, color: "text-emerald-400" },
    {
      label: "Blocked / Failed",
      value: (counts.blocked_tasks ?? 0) + (counts.failed_tasks ?? 0),
      icon: XCircle,
      color: "text-rose-400",
    },
    { label: "Live Sessions", value: counts.active_sessions ?? 0, icon: Monitor, color: "text-blue-400" },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-white">Dashboard</h2>
          <p className="text-xs text-[#A3A3A3]">
            Real-time overview of your autonomous Chromium tasks, approvals, sessions, and reports.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={load}
            className="btn-secondary px-3.5 py-1.5 text-xs font-semibold"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => onNavigate("workspace")}
            className="btn-primary px-4 py-1.5 text-xs font-semibold"
          >
            New Task
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {data?.storage && (
        <div className="flex items-start gap-2.5 rounded-2xl border border-[#525252]/50 bg-[#262626] px-4 py-3 text-xs text-[#A3A3A3] shadow-md">
          <Database className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" />
          <div>
            <span className="font-semibold text-white">Persistence: </span>
            {cloudSyncStatus === "synced"
              ? "Firebase Cloud Firestore sync active + local SQLite WAL cache. Your tasks, execution steps, reports, settings, approvals, and integrations persist across restarts, redeploys, and relogins."
              : cloudSyncStatus === "syncing"
                ? "Syncing account data with Firebase Cloud Firestore..."
                : "Local SQLite WAL storage active (data/z-operator.db). Sign in with Google using the same verified email to enable durable Cloud Firestore sync across container restarts and redeploys."}
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {stats.map((s) => {
          const Icon = s.icon;
          return (
            <GlowCard key={s.label} className="p-4" glow glowColor="rgba(255, 255, 255, 0.04)">
              <div className="flex items-center justify-between">
                <Icon className={`h-4 w-4 ${s.color}`} />
                <span className="font-mono text-2xl font-bold text-white">{s.value}</span>
              </div>
              <p className="mt-2 text-[11px] font-medium text-[#A3A3A3]">{s.label}</p>
            </GlowCard>
          );
        })}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <GlowCard className="p-5">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white">
              Recent Tasks
            </h3>
            <button
              type="button"
              onClick={() => onNavigate("tasks")}
              className="text-xs text-[#3B82F6] hover:text-[#8B5CF6] transition-colors"
            >
              View all
            </button>
          </div>
          {(!data?.recent_tasks || data.recent_tasks.length === 0) ? (
            <p className="py-8 text-center text-xs text-[#A3A3A3]">
              No tasks executed yet. Launch your first real browser agent task from the Workspace.
            </p>
          ) : (
            <div className="divide-y divide-[#525252]/20">
              {data.recent_tasks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onOpenTask(t.id)}
                  className="flex w-full items-center justify-between gap-3 py-2.5 text-left transition hover:bg-[#525252]/20 px-2.5 rounded-xl"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-white font-medium">{t.instruction}</p>
                    <p className="truncate font-mono text-[10px] text-[#A3A3A3]">
                      {t.current_url || t.target_url || "No URL"} • {new Date(t.created_at).toLocaleString()}
                    </p>
                  </div>
                  <StatusBadge status={t.status} />
                </button>
              ))}
            </div>
          )}
        </GlowCard>

        <div className="space-y-5">
          <GlowCard className="p-5">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#FCD34D]">
                Pending Approvals
              </h3>
              <button
                type="button"
                onClick={() => onNavigate("approvals")}
                className="text-xs text-[#F59E0B] hover:text-[#F97316] transition-colors"
              >
                Open center
              </button>
            </div>
            {(!data?.pending_approvals || data.pending_approvals.length === 0) ? (
              <p className="py-4 text-center text-xs text-[#A3A3A3]">
                No actions waiting for approval.
              </p>
            ) : (
              <div className="space-y-2">
                {data.pending_approvals.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => onNavigate("approvals")}
                    className="w-full rounded-xl border border-[#F59E0B]/40 bg-[#000000]/40 p-3 text-left transition hover:bg-[#F59E0B]/10 hover:border-[#F59E0B]/60"
                  >
                    <p className="truncate text-xs font-semibold text-white">{a.description}</p>
                    <p className="truncate font-mono text-[10px] text-[#A3A3A3]">{a.target_url}</p>
                  </button>
                ))}
              </div>
            )}
          </GlowCard>

          <GlowCard className="p-5">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-[0.14em] text-white">
                <FileSpreadsheet className="h-3.5 w-3.5 text-[#8B5CF6]" />
                Recent Reports
              </h3>
              <button
                type="button"
                onClick={() => onNavigate("reports")}
                className="text-xs text-[#8B5CF6] hover:text-[#D946EF] transition-colors"
              >
                View all ({counts.total_reports ?? 0})
              </button>
            </div>
            {(!data?.recent_reports || data.recent_reports.length === 0) ? (
              <p className="py-4 text-center text-xs text-[#A3A3A3]">
                No CSV/XLSX reports generated yet.
              </p>
            ) : (
              <div className="divide-y divide-[#525252]/20">
                {data.recent_reports.slice(0, 4).map((r) => (
                  <div key={r.id} className="flex items-center justify-between py-2 text-xs">
                    <span className="truncate font-mono text-white">{r.filename}</span>
                    <span className="ml-2 shrink-0 uppercase text-[#3B82F6] font-semibold text-[11px]">
                      {r.format} • {r.record_count} rows
                    </span>
                  </div>
                ))}
              </div>
            )}
          </GlowCard>
        </div>
      </div>
    </div>
  );
}

