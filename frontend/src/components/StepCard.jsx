import React from "react";
import { motion } from "framer-motion";
import GlowCard from "./GlowCard.jsx";

const ACTION_BADGES = {
  readonly: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
  write: "border-amber-500/40 bg-amber-500/15 text-amber-300",
  consequential: "border-rose-500/50 bg-rose-500/20 text-rose-300",
};

const STATUS_PILLS = {
  pending: "bg-slate-500/20 text-slate-300 border-slate-500/30",
  paused: "bg-purple-500/20 text-purple-300 border-purple-500/40",
  approved: "bg-cyan-500/20 text-cyan-300 border-cyan-500/40",
  rejected: "bg-rose-500/20 text-rose-300 border-rose-500/40",
  done: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40",
  error: "bg-red-500/25 text-red-300 border-red-500/50",
};

export function resolveScreenshotUrl(path) {
  if (!path) return null;
  if (path.startsWith("http://") || path.startsWith("https://") || path.startsWith("data:")) {
    return path;
  }
  const normalized = path.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return `http://localhost:8000${normalized}`;
  return `http://localhost:8000/${normalized}`;
}

function formatTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export default function StepCard({ step }) {
  const actionStyle = ACTION_BADGES[step.action_type] || ACTION_BADGES.readonly;
  const statusStyle = STATUS_PILLS[step.status] || STATUS_PILLS.pending;
  const mime = step.screenshot_path && step.screenshot_path.endsWith(".jpg") ? "image/jpeg" : "image/png";
  const screenshotUrl = step.screenshot_base64
    ? `data:${mime};base64,${step.screenshot_base64}`
    : resolveScreenshotUrl(step.screenshot_path);
  const fullSizeUrl = resolveScreenshotUrl(step.screenshot_path) || screenshotUrl;

  return (
    <motion.div
      initial={{ opacity: 0, x: -24 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.28, ease: "easeOut" }}
    >
      <GlowCard
        glow={step.status === "paused"}
        glowColor="rgba(168, 85, 247, 0.35)"
        className="p-4 hover:border-white/[0.16]"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
          {/* Step index badge */}
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-cyan-400/30 bg-cyan-400/10 text-sm font-bold text-cyan-300">
            {step.step_index}
          </div>

          {/* Content */}
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${actionStyle}`}
              >
                {step.action_type}
              </span>
              <span
                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize ${statusStyle}`}
              >
                {step.status}
              </span>
              <span className="ml-auto flex items-center gap-2 text-[11px] font-mono text-gray-500">
                {typeof step.duration_ms === "number" && (
                  <span className="rounded bg-white/[0.05] px-1.5 py-0.5 text-[10px] text-cyan-300/80">
                    {(step.duration_ms / 1000).toFixed(1)}s
                  </span>
                )}
                <span>{formatTime(step.timestamp)}</span>
              </span>
            </div>

            <p className="text-sm leading-relaxed text-[#E5E7EB] break-words">
              {step.description}
            </p>
          </div>

          {/* Screenshot thumbnail */}
          {screenshotUrl && (
            <button
              type="button"
              onClick={() => window.open(fullSizeUrl, "_blank", "noopener,noreferrer")}
              title="Open full-size screenshot"
              className="group relative h-20 w-32 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-black/50 transition hover:border-cyan-400/60"
            >
              <img
                src={screenshotUrl}
                alt={`Step ${step.step_index} screenshot`}
                className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
              />
              <span className="absolute inset-x-0 bottom-0 bg-black/70 px-1.5 py-0.5 text-[10px] text-cyan-200 opacity-0 transition group-hover:opacity-100">
                View Full
              </span>
            </button>
          )}
        </div>
      </GlowCard>
    </motion.div>
  );
}
