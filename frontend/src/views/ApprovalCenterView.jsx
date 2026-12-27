import React, { useEffect, useState } from "react";
import { ShieldAlert, Check, X, RefreshCw, Clock } from "lucide-react";
import GlowCard from "../components/GlowCard.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import AuthImage from "../components/AuthImage.jsx";
import { apiFetch } from "../api.js";

function formatApprovalDateTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatApprovalTypeLabel(toolName) {
  if (toolName === "auth_challenge") return "Sign-in / Verification";
  if (toolName === "request_human_approval") return "Critical Action";
  return toolName || "action";
}

export default function ApprovalCenterView({ onOpenTask }) {
  const [approvals, setApprovals] = useState([]);
  const [filter, setFilter] = useState("all");
  const [reasons, setReasons] = useState({});
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState("");

  const load = async () => {
    setError("");
    try {
      const data = await apiFetch(`/api/approvals?status=${encodeURIComponent(filter)}`);
      setApprovals(data || []);
    } catch (err) {
      setError(err.message || "Failed to load approvals.");
    }
  };

  useEffect(() => {
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [filter]);

  const decide = async (approvalId, decision) => {
    setBusyId(approvalId);
    setError("");
    try {
      await apiFetch(`/api/approvals/${encodeURIComponent(approvalId)}/decide`, {
        method: "POST",
        body: {
          decision,
          reason: (reasons[approvalId] || "").trim() || null,
        },
      });
      await load();
    } catch (err) {
      setError(err.message || "Decision failed.");
      await load();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-white">Approval Center</h2>
          <p className="text-xs text-[#A3A3A3]">
            Review consequential browser actions paused for human authorization, inspect screenshot evidence, and audit past decisions.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 text-xs text-white outline-none focus:border-[#3B82F6]"
          >
            <option value="all" className="bg-[#262626] text-white">All</option>
            <option value="pending" className="bg-[#262626] text-white">Pending</option>
            <option value="approved" className="bg-[#262626] text-white">Approved</option>
            <option value="rejected" className="bg-[#262626] text-white">Rejected</option>
          </select>
          <button
            type="button"
            onClick={load}
            className="btn-secondary !px-3 !py-1.5 text-xs"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 px-4 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      {approvals.length === 0 ? (
        <GlowCard className="flex flex-col items-center justify-center py-14 text-center">
          <ShieldAlert className="mb-2 h-8 w-8 text-[#525252]" />
          <p className="text-sm text-[#A3A3A3]">No approval records found.</p>
        </GlowCard>
      ) : (
        <div className="space-y-4">
          {approvals.map((a) => (
            <GlowCard
              key={a.id}
              className="p-5"
              glow={a.status === "pending"}
              glowColor="rgba(245, 158, 11, 0.25)"
            >
              <div className="flex flex-col gap-4 lg:flex-row">
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge status={a.status} />
                    <span className="rounded-lg border border-[#525252]/40 bg-[#000000]/40 px-2 py-0.5 font-mono text-[10px] text-violet-300">
                      {formatApprovalTypeLabel(a.tool_name)}
                    </span>
                    <button
                      type="button"
                      onClick={() => onOpenTask(a.task_id)}
                      className="font-mono text-[10px] text-blue-400 hover:text-blue-300 hover:underline"
                    >
                      Task {a.task_id.slice(0, 8)} • Step #{a.step_index}
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono text-[#A3A3A3]">
                    {a.created_at && (
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        Requested: {formatApprovalDateTime(a.created_at)}
                      </span>
                    )}
                    {a.decided_at && (
                      <span className="inline-flex items-center gap-1 text-white/80">
                        <Clock className="h-3 w-3 text-[#10B981]" />
                        {a.status === "approved" ? "Approved" : "Decided"}: {formatApprovalDateTime(a.decided_at)}
                      </span>
                    )}
                  </div>
                  <p className="text-sm font-semibold text-white">{a.description}</p>
                  {a.target_url && (
                    <p className="font-mono text-[11px] text-blue-300/80 break-all">
                      {a.target_url}
                    </p>
                  )}
                  <p className="text-xs text-[#A3A3A3]">
                    <span className="font-medium text-white">Rationale:</span> {a.rationale}
                  </p>
                  {a.reason && (
                    <p className="text-xs text-amber-300">
                      Decision note: {a.reason}
                    </p>
                  )}

                  {a.status === "pending" && (
                    <div className="flex flex-wrap items-center gap-2 pt-2">
                      <input
                        type="text"
                        value={reasons[a.id] || ""}
                        onChange={(e) =>
                          setReasons((prev) => ({ ...prev, [a.id]: e.target.value }))
                        }
                        placeholder="Optional note / rejection reason..."
                        className="min-w-[200px] flex-1 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
                      />
                      <button
                        type="button"
                        disabled={busyId === a.id}
                        onClick={() => decide(a.id, "approve")}
                        className="btn-success !px-3.5 !py-1.5 text-xs disabled:opacity-50"
                      >
                        <Check className="h-3.5 w-3.5" />
                        Approve
                      </button>
                      <button
                        type="button"
                        disabled={busyId === a.id}
                        onClick={() => decide(a.id, "reject")}
                        className="btn-destructive !px-3.5 !py-1.5 text-xs disabled:opacity-50"
                      >
                        <X className="h-3.5 w-3.5" />
                        Reject
                      </button>
                    </div>
                  )}
                </div>

                {a.screenshot_path && (
                  <div className="shrink-0 lg:w-64">
                    <AuthImage
                      src={a.screenshot_path}
                      alt="Approval screenshot evidence"
                      className="max-h-44 w-full rounded-xl border border-[#525252]/40 bg-[#000000]/60 object-contain shadow-lg"
                    />
                  </div>
                )}
              </div>
            </GlowCard>
          ))}
        </div>
      )}
    </div>
  );
}
