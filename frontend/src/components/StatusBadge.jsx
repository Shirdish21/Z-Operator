import React from "react";

const STATUS_STYLES = {
  planning: "border-[#525252] bg-[#525252]/30 text-[#A3A3A3]",
  running: "border-[#3B82F6]/50 bg-[#3B82F6]/15 text-[#93C5FD]",
  resuming: "border-[#3B82F6]/50 bg-[#3B82F6]/15 text-[#93C5FD]",
  waiting_for_approval: "border-[#F59E0B]/50 bg-[#F59E0B]/15 text-[#FCD34D]",
  awaiting_decision: "border-[#3B82F6]/50 bg-[#3B82F6]/15 text-[#93C5FD]",
  needs_user_action: "border-[#F59E0B]/60 bg-[#F59E0B]/20 text-[#FDE68A]",
  paused: "border-[#F59E0B]/50 bg-[#F59E0B]/15 text-[#FCD34D]",
  completed: "border-[#10B981]/50 bg-[#10B981]/15 text-[#6EE7B7]",
  partial: "border-[#F59E0B]/40 bg-[#F59E0B]/15 text-[#FDE68A]",
  blocked: "border-[#F97316]/60 bg-[#F97316]/20 text-[#FDBA74]",
  failed: "border-[#F43F5E]/50 bg-[#F43F5E]/15 text-[#FDA4AF]",
  cancelled: "border-[#525252] bg-[#525252]/30 text-[#A3A3A3]",
  pending: "border-[#F59E0B]/40 bg-[#F59E0B]/15 text-[#FCD34D]",
  approved: "border-[#10B981]/50 bg-[#10B981]/15 text-[#6EE7B7]",
  rejected: "border-[#F43F5E]/50 bg-[#F43F5E]/15 text-[#FDA4AF]",
  active: "border-[#3B82F6]/50 bg-[#3B82F6]/15 text-[#93C5FD]",
  idle: "border-[#10B981]/40 bg-[#10B981]/10 text-[#6EE7B7]",
  manual_takeover: "border-[#8B5CF6]/50 bg-[#8B5CF6]/15 text-[#C4B5FD]",
  closed: "border-[#525252] bg-[#525252]/20 text-[#A3A3A3]",
  expired: "border-[#525252] bg-[#525252]/20 text-[#A3A3A3]",
  reachable: "border-[#10B981]/50 bg-[#10B981]/15 text-[#6EE7B7]",
  unreachable: "border-[#F43F5E]/50 bg-[#F43F5E]/15 text-[#FDA4AF]",
  configured: "border-[#3B82F6]/50 bg-[#3B82F6]/15 text-[#93C5FD]",
  pending_approval: "border-[#F59E0B]/50 bg-[#F59E0B]/15 text-[#FCD34D]",
  downloading: "border-[#3B82F6]/50 bg-[#3B82F6]/15 text-[#93C5FD]",
  ready: "border-[#10B981]/50 bg-[#10B981]/15 text-[#6EE7B7]",
  transferring: "border-[#8B5CF6]/50 bg-[#8B5CF6]/15 text-[#C4B5FD]",
  skipped: "border-[#525252] bg-[#525252]/30 text-[#A3A3A3]",
};

export default function StatusBadge({ status, className = "" }) {
  const key = String(status || "unknown").toLowerCase();
  const label = key.replace(/_/g, " ");
  const style = STATUS_STYLES[key] || "border-[#525252] bg-[#525252]/25 text-[#A3A3A3]";

  return (
    <span
      className={`inline-flex items-center rounded-lg border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${style} ${className}`}
    >
      {label}
    </span>
  );
}
