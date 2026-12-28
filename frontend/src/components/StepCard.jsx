import React, { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, AlertTriangle, Globe, Wrench, Cloud, CloudOff, Loader2 } from "lucide-react";
import GlowCard from "./GlowCard.jsx";
import AuthImage from "./AuthImage.jsx";

const ACTION_BADGES = {
  readonly: "bg-[#525252]/25 text-[#A3A3A3] border-[#525252]/50",
  write: "bg-[#F59E0B]/15 text-[#FCD34D] border-[#F59E0B]/40",
  consequential: "bg-[#F43F5E]/15 text-[#FDA4AF] border-[#F43F5E]/40",
};

const STATUS_DOTS = {
  pending: "bg-[#525252]",
  running: "bg-[#3B82F6] animate-pulse",
  paused: "bg-[#F59E0B] animate-pulse",
  approved: "bg-[#10B981]",
  rejected: "bg-[#F43F5E]",
  done: "bg-[#10B981]",
  recovered: "bg-[#F59E0B]",
  error: "bg-[#F43F5E]",
  cancelled: "bg-[#525252]",
};

function getScreenshotSyncBadge(step, shotStatus, shotMeta) {
  const effectiveStatus = shotMeta?.cloudStatus || step.screenshot_cloud_status || null;
  const chunks = shotMeta?.chunkCount || step.screenshot_chunk_count || null;
  const retrievedFromCloud = shotMeta?.source === "firestore";

  if (retrievedFromCloud) {
    return {
      label: chunks ? `Cloud Restored (${chunks}c)` : "Cloud Restored",
      cls: "border-blue-500/40 bg-blue-500/15 text-blue-200",
      icon: Cloud,
      title: `Reconstructed & SHA-256 verified from Cloud Firestore${chunks ? ` (${chunks} chunk${chunks > 1 ? "s" : ""})` : ""}`,
    };
  }
  if (effectiveStatus === "synced") {
    return {
      label: chunks ? `Firestore (${chunks}c)` : "Firestore Synced",
      cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
      icon: Cloud,
      title: `Permanently backed up in Cloud Firestore${chunks ? ` (${chunks} chunk${chunks > 1 ? "s" : ""})` : ""}`,
    };
  }
  if (effectiveStatus === "uploading") {
    return {
      label: "Uploading...",
      cls: "border-blue-500/40 bg-blue-500/10 text-blue-300",
      icon: Loader2,
      spin: true,
      title: "Uploading chunked image to Cloud Firestore",
    };
  }
  if (effectiveStatus === "quota_exceeded") {
    return {
      label: "Quota Limited",
      cls: "border-amber-500/40 bg-amber-500/10 text-amber-300",
      icon: CloudOff,
      title: step.screenshot_cloud_error || "Firestore quota reached; saved in local cache",
    };
  }
  if (effectiveStatus === "failed") {
    return {
      label: "Sync Failed",
      cls: "border-rose-500/40 bg-rose-500/10 text-rose-300",
      icon: CloudOff,
      title: step.screenshot_cloud_error || "Cloud Firestore upload failed; cached locally",
    };
  }
  if (effectiveStatus === "pending") {
    return {
      label: "Sync Pending",
      cls: "border-amber-500/35 bg-amber-500/10 text-amber-200",
      icon: Cloud,
      title: "Queued for Cloud Firestore upload",
    };
  }
  if (effectiveStatus === "local_only") {
    return {
      label: "Local Cache",
      cls: "border-[#525252]/50 bg-[#000000]/50 text-[#A3A3A3]",
      icon: CloudOff,
      title: "Stored in local cache only (sign in with Google for Cloud Firestore sync)",
    };
  }
  if (shotStatus === "missing" || shotStatus === "error") {
    return null;
  }
  return null;
}

export default function StepCard({ step }) {
  const [showFullShot, setShowFullShot] = useState(false);
  const [shotStatus, setShotStatus] = useState("loading");
  const [shotMeta, setShotMeta] = useState(null);

  const badgeClass =
    ACTION_BADGES[step.action_type] ||
    "bg-[#525252]/20 text-[#A3A3A3] border-[#525252]/40";
  const dotClass = STATUS_DOTS[step.status] || "bg-[#525252]";
  const isPaused = step.status === "paused";
  const hasShot = Boolean(step.screenshot_base64 || step.screenshot_path);
  const syncBadge = hasShot ? getScreenshotSyncBadge(step, shotStatus, shotMeta) : null;

  return (
    <>
      <motion.div
        layout
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.25, ease: "easeOut" }}
      >
        <GlowCard
          className={`p-4 ${isPaused ? "pulse-amber-border" : ""}`}
          glow={isPaused || step.status === "running"}
          glowColor={
            isPaused ? "rgba(245, 158, 11, 0.25)" : "rgba(59, 130, 246, 0.2)"
          }
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <div className="min-w-0 flex-1">
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                <span className="font-mono text-[11px] font-semibold text-[#A3A3A3]">
                  #{step.step_index}
                </span>
                <span className={`inline-block h-2 w-2 rounded-full ${dotClass}`} />
                <span
                  className={`rounded-lg border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${badgeClass}`}
                >
                  {step.action_type}
                </span>
                {step.tool_name && (
                  <span className="inline-flex items-center gap-1 rounded-lg border border-[#525252]/50 bg-[#000000]/40 px-2 py-0.5 font-mono text-[10px] text-[#C4B5FD]">
                    <Wrench className="h-2.5 w-2.5" />
                    {step.tool_name}
                  </span>
                )}
                <span className="text-[11px] capitalize text-[#A3A3A3]">
                  {step.status}
                </span>
                {syncBadge && (
                  <span
                    title={syncBadge.title}
                    className={`inline-flex items-center gap-1 rounded-lg border px-1.5 py-0.5 font-mono text-[10px] ${syncBadge.cls}`}
                  >
                    <syncBadge.icon
                      className={`h-2.5 w-2.5 ${syncBadge.spin ? "animate-spin" : ""}`}
                    />
                    {syncBadge.label}
                  </span>
                )}
                {typeof step.duration_ms === "number" && (
                  <span className="ml-auto font-mono text-[11px] text-[#A3A3A3]">
                    {step.duration_ms < 1000
                      ? `${step.duration_ms}ms`
                      : `${(step.duration_ms / 1000).toFixed(2)}s`}
                  </span>
                )}
              </div>

              <p className="text-sm leading-relaxed text-white font-medium">
                {step.description}
              </p>

              {step.url && (
                <div className="mt-1.5 flex items-center gap-1.5 font-mono text-[11px] text-[#3B82F6]">
                  <Globe className="h-3 w-3 shrink-0" />
                  <span className="truncate">{step.url}</span>
                </div>
              )}

              {step.reason && (
                <p className="mt-1.5 text-xs leading-relaxed text-[#A3A3A3]">
                  <span className="font-medium text-white">Reasoning: </span>
                  {step.reason}
                </p>
              )}

              {step.observation_summary && (
                <div className="mt-2.5 rounded-xl border border-[#525252]/40 bg-[#000000]/60 px-3 py-2 font-mono text-[10px] leading-relaxed text-[#A3A3A3]">
                  {step.observation_summary}
                </div>
              )}

              {step.error && (
                <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{step.error}</span>
                </div>
              )}
            </div>

            {hasShot && (
              <div className="shrink-0">
                <button
                  type="button"
                  disabled={shotStatus !== "loaded"}
                  onClick={() => {
                    if (shotStatus === "loaded") setShowFullShot(true);
                  }}
                  className={`group relative block overflow-hidden rounded-xl border border-[#525252]/50 bg-[#000000]/60 transition ${
                    shotStatus === "loaded"
                      ? "hover:border-[#3B82F6]/60 hover:shadow-[0_0_15px_rgba(59,130,246,0.2)] cursor-pointer"
                      : "cursor-default"
                  }`}
                  title={
                    shotStatus === "loaded"
                      ? "Click to inspect full screenshot"
                      : shotMeta?.errorMessage || "Screenshot unavailable"
                  }
                >
                  <AuthImage
                    src={step.screenshot_path}
                    base64={step.screenshot_base64}
                    alt={`Step ${step.step_index} browser capture`}
                    compact
                    onStatusChange={(st, meta) => {
                      setShotStatus(st);
                      if (meta) setShotMeta(meta);
                    }}
                    className={
                      shotStatus === "loaded"
                        ? "h-20 w-36 object-cover object-top transition duration-200 group-hover:scale-105"
                        : "h-20 w-36"
                    }
                  />
                  {shotStatus === "loaded" && (
                    <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent px-2 py-0.5 text-[9px] font-medium text-white opacity-0 transition group-hover:opacity-100">
                      Inspect Image
                    </span>
                  )}
                </button>
              </div>
            )}
          </div>
        </GlowCard>
      </motion.div>

      <AnimatePresence>
        {showFullShot && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
            onClick={() => setShowFullShot(false)}
          >
            <div
              className="relative max-h-[90vh] max-w-5xl overflow-hidden rounded-2xl border border-[#525252]/50 bg-[#262626] p-3 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mb-2 flex items-center justify-between gap-3 px-2 py-1">
                <div className="min-w-0 flex-1">
                  <span className="font-mono text-xs text-white">
                    Step #{step.step_index} — {step.url || "Browser Capture"}
                  </span>
                  {(shotMeta?.sha256 || syncBadge) && (
                    <p className="mt-0.5 font-mono text-[10px] text-[#A3A3A3]">
                      {syncBadge ? `${syncBadge.label}` : ""}
                      {shotMeta?.sha256 ? ` • SHA-256: ${shotMeta.sha256.slice(0, 16)}…` : ""}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setShowFullShot(false)}
                  className="rounded-xl p-1.5 text-[#A3A3A3] transition hover:bg-[#525252]/40 hover:text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <AuthImage
                src={step.screenshot_path}
                base64={step.screenshot_base64}
                alt={`Step ${step.step_index} full capture`}
                className="max-h-[80vh] w-auto rounded-xl border border-[#525252]/40 object-contain"
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
