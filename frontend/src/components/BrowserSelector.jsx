import React, { useEffect, useState } from "react";
import { Compass, Layers, AlertTriangle, CheckCircle2, RefreshCw, ShieldAlert } from "lucide-react";
import { apiFetch } from "../api.js";

export function formatBrowserTypeLabel(browserType) {
  return browserType === "my_edge" ? "My Microsoft Edge" : "New Managed Browser";
}

export function formatBrowserStatusLabel(status) {
  switch (status) {
    case "attached_cdp":
      return "CDP Connected";
    case "dedicated_fallback":
      return "Dedicated Edge Profile";
    case "connected":
      return "Connected";
    case "profile_locked":
      return "Profile Locked";
    case "cloud_mode_blocked":
      return "Cloud Mode Blocked";
    case "unavailable":
      return "Unavailable";
    case "disconnected":
      return "Disconnected";
    case "error":
      return "Connection Error";
    default:
      return "Pending";
  }
}

export function BrowserTypeBadge({ browserType, connectionStatus, profileId, compact = false }) {
  const isEdge = browserType === "my_edge";
  const Icon = isEdge ? Compass : Layers;
  const label = formatBrowserTypeLabel(browserType);
  const statusText =
    connectionStatus && connectionStatus !== "pending"
      ? formatBrowserStatusLabel(connectionStatus)
      : null;

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-lg border font-mono ${
        compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-[10px]"
      } ${
        isEdge
          ? "border-[#8B5CF6]/50 bg-[#8B5CF6]/15 text-[#DDD6FE]"
          : "border-[#3B82F6]/40 bg-[#3B82F6]/10 text-[#BFDBFE]"
      }`}
      title={
        profileId
          ? `${label} • Profile: ${profileId}${statusText ? ` • ${statusText}` : ""}`
          : statusText
            ? `${label} • ${statusText}`
            : label
      }
    >
      <Icon className="h-3 w-3 shrink-0" />
      <span>{isEdge ? "My Edge" : "Managed"}</span>
      {!compact && statusText && (
        <span className="border-l border-white/15 pl-1.5 text-[9px] uppercase tracking-wider opacity-85">
          {statusText}
        </span>
      )}
    </span>
  );
}

export default function BrowserSelector({
  value = "managed",
  onChange,
  profileId = null,
  onProfileChange,
  useDedicatedFallback = false,
  onDedicatedFallbackChange,
  disabled = false,
}) {
  const [diag, setDiag] = useState(null);
  const [checking, setChecking] = useState(false);

  const loadDiagnostics = async () => {
    setChecking(true);
    try {
      const data = await apiFetch("/api/browser/diagnostics");
      setDiag(data || null);
    } catch {
      setDiag(null);
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void loadDiagnostics();
  }, []);

  const isCloudMode = diag?.execution_mode === "cloud";
  const edgeReady = Boolean(diag?.available_modes?.my_edge);
  const fallbackReady = Boolean(diag?.available_modes?.my_edge_dedicated_fallback);
  const anyLocked = Boolean(diag?.any_profile_locked);
  const profiles = Array.isArray(diag?.profiles) ? diag.profiles : [];

  const handleSelect = (nextType) => {
    if (disabled || typeof onChange !== "function") return;
    onChange(nextType);
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#A3A3A3]">
          Browser Environment
        </span>
        <button
          type="button"
          onClick={() => void loadDiagnostics()}
          disabled={checking}
          className="inline-flex items-center gap-1 rounded-lg border border-[#525252]/50 bg-[#000000]/40 px-2 py-0.5 text-[10px] text-[#A3A3A3] transition hover:border-[#3B82F6]/60 hover:text-white disabled:opacity-50"
          title="Recheck local Microsoft Edge availability and CDP status"
        >
          <RefreshCw className={`h-2.5 w-2.5 ${checking ? "animate-spin" : ""}`} />
          {checking ? "Checking..." : "Check Edge"}
        </button>
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2">
        {/* Option A: My Microsoft Edge */}
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleSelect("my_edge")}
          aria-pressed={value === "my_edge"}
          className={`flex items-start gap-3 rounded-xl border p-3 text-left transition-all duration-150 disabled:opacity-60 ${
            value === "my_edge"
              ? "border-[#8B5CF6]/80 bg-gradient-to-br from-[#8B5CF6]/20 to-[#3B82F6]/10 shadow-[0_0_16px_rgba(139,92,246,0.2)]"
              : "border-[#525252]/50 bg-[#000000]/40 hover:border-[#8B5CF6]/50"
          }`}
        >
          <div
            className={`mt-0.5 rounded-lg p-2 ${
              value === "my_edge"
                ? "bg-[#8B5CF6]/25 text-[#DDD6FE]"
                : "bg-[#262626] text-[#A3A3A3]"
            }`}
          >
            <Compass className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-xs font-semibold text-white">My Microsoft Edge</span>
              {diag && (
                <span
                  className={`font-mono text-[10px] ${
                    edgeReady
                      ? "text-emerald-300"
                      : isCloudMode
                        ? "text-amber-300"
                        : "text-rose-300"
                  }`}
                >
                  {edgeReady ? "CDP Ready" : isCloudMode ? "Local Only" : anyLocked ? "Locked" : "Not Attached"}
                </span>
              )}
            </div>
            <p className="text-[11px] leading-snug text-[#A3A3A3]">
              Use your local Edge sessions for authenticated sites, manual MFA, and Google-protected logins.
            </p>
          </div>
        </button>

        {/* Option B: New Managed Browser (Default) */}
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleSelect("managed")}
          aria-pressed={value === "managed"}
          className={`flex items-start gap-3 rounded-xl border p-3 text-left transition-all duration-150 disabled:opacity-60 ${
            value === "managed"
              ? "border-[#3B82F6]/80 bg-gradient-to-br from-[#3B82F6]/20 to-[#8B5CF6]/10 shadow-[0_0_16px_rgba(59,130,246,0.2)]"
              : "border-[#525252]/50 bg-[#000000]/40 hover:border-[#3B82F6]/50"
          }`}
        >
          <div
            className={`mt-0.5 rounded-lg p-2 ${
              value === "managed"
                ? "bg-[#3B82F6]/25 text-[#BFDBFE]"
                : "bg-[#262626] text-[#A3A3A3]"
            }`}
          >
            <Layers className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-xs font-semibold text-white">New Managed Browser</span>
              <span className="font-mono text-[10px] text-emerald-300">Default • Ready</span>
            </div>
            <p className="text-[11px] leading-snug text-[#A3A3A3]">
              Launch an isolated Playwright browser session with clean cookies, storage, and state.
            </p>
          </div>
        </button>
      </div>

      {/* Contextual status / warning when My Microsoft Edge is selected */}
      {value === "my_edge" && diag && (
        <div className="space-y-2">
          {isCloudMode ? (
            <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-200">
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="space-y-0.5">
                <p className="font-semibold text-amber-100">
                  My Microsoft Edge requires Local Mode
                </p>
                <p className="text-amber-200/90">
                  Z-Operator is currently running in Cloud Mode and will not silently switch browsers. Start Z-Operator locally (`npm run dev:local`) or choose New Managed Browser.
                </p>
              </div>
            </div>
          ) : edgeReady ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/20 px-3 py-2 text-[11px] text-emerald-200">
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                Attached to Edge CDP ({diag.edge_cdp?.browser || "Microsoft Edge"} at{" "}
                <span className="font-mono">{diag.edge_cdp?.cdp_url}</span>)
              </span>
              {profiles.length > 0 && typeof onProfileChange === "function" && (
                <select
                  value={profileId || profiles.find((p) => p.is_default)?.id || profiles[0]?.id || ""}
                  onChange={(e) => onProfileChange(e.target.value || null)}
                  disabled={disabled}
                  className="rounded-lg border border-[#525252]/60 bg-[#000000]/70 px-2 py-0.5 font-mono text-[10px] text-white outline-none focus:border-[#8B5CF6]"
                >
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.id}){p.locked ? " [in use]" : ""}
                    </option>
                  ))}
                </select>
              )}
            </div>
          ) : (
            <div className="space-y-2 rounded-xl border border-rose-500/40 bg-rose-950/20 px-3 py-2.5 text-[11px] text-rose-200">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                <div className="space-y-1">
                  <p className="font-semibold text-rose-100">
                    {anyLocked
                      ? "Existing Edge profile is locked (no active CDP endpoint)"
                      : "Edge CDP endpoint not reachable"}
                  </p>
                  <p className="text-rose-200/90">
                    Z-Operator never forces access to a locked profile, copies cookies, or closes your browser. Run{" "}
                    <span className="font-mono text-white">scripts\launch-edge-cdp.bat</span> on Windows to open Edge with loopback debugging, then click Check Edge.
                  </p>
                </div>
              </div>
              {fallbackReady && typeof onDedicatedFallbackChange === "function" && (
                <label className="flex items-center gap-2 border-t border-rose-500/20 pt-2 text-[11px] text-white cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useDedicatedFallback}
                    onChange={(e) => onDedicatedFallbackChange(e.target.checked)}
                    disabled={disabled}
                    className="h-3.5 w-3.5 rounded accent-[#8B5CF6]"
                  />
                  Use Z-Operator&apos;s dedicated persistent Edge profile if direct attachment is unavailable (explicit opt-in)
                </label>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
