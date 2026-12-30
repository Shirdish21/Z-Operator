import React, { useEffect, useState } from "react";
import { Save, Trash2, Database, CheckCircle2, Compass, RefreshCw, AlertTriangle } from "lucide-react";
import GlowCard from "../components/GlowCard.jsx";
import { apiFetch } from "../api.js";

export default function SettingsView({ onSettingsSaved }) {
  const [settings, setSettings] = useState(null);
  const [storage, setStorage] = useState(null);
  const [timeoutConfig, setTimeoutConfig] = useState(null);
  const [geminiConfigured, setGeminiConfigured] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");
  const [error, setError] = useState("");
  const [browserDiag, setBrowserDiag] = useState(null);
  const [diagLoading, setDiagLoading] = useState(false);

  const loadBrowserDiagnostics = async () => {
    setDiagLoading(true);
    try {
      const report = await apiFetch("/api/browser/diagnostics");
      setBrowserDiag(report || null);
    } catch {
      setBrowserDiag(null);
    } finally {
      setDiagLoading(false);
    }
  };

  const load = async () => {
    try {
      const data = await apiFetch("/api/settings");
      setSettings(data.settings);
      setStorage(data.storage);
      setTimeoutConfig(data.task_timeout_config || null);
      setGeminiConfigured(Boolean(data.gemini_configured));
    } catch (err) {
      setError(err.message || "Failed to load settings.");
    }
  };

  useEffect(() => {
    load();
    void loadBrowserDiagnostics();
  }, []);

  const handleSave = async (e) => {
    e.preventDefault();
    if (!settings) return;
    setSaving(true);
    setError("");
    setSavedNotice("");
    try {
      const res = await apiFetch("/api/settings", {
        method: "PUT",
        body: settings,
      });
      setSettings(res.settings);
      if (typeof onSettingsSaved === "function") {
        void onSettingsSaved(res.settings);
      }
      setSavedNotice("Settings saved.");
      setTimeout(() => setSavedNotice(""), 2500);
    } catch (err) {
      setError(err.message || "Failed to save settings.");
    } finally {
      setSaving(false);
    }
  };

  const handlePurge = async () => {
    if (!settings) return;
    setError("");
    setSavedNotice("");
    try {
      const res = await apiFetch("/api/settings/purge-old", {
        method: "POST",
        body: { retention_days: settings.retention_days },
      });
      setSavedNotice(`Purged ${res.removed} task(s) older than ${res.retention_days} day(s).`);
    } catch (err) {
      setError(err.message || "Purge failed.");
    }
  };

  if (!settings) {
    return (
      <GlowCard className="p-8 text-center text-xs text-[#A3A3A3]">
        Loading settings...
      </GlowCard>
    );
  }

  return (
    <div className="space-y-5 max-w-3xl">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-white">Settings</h2>
        <p className="text-xs text-[#A3A3A3]">
          Configure execution budgets, safety policies, screenshot capture, and data retention. API keys remain server-side only.
        </p>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 px-4 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}
      {savedNotice && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-950/20 px-4 py-2 text-xs text-emerald-300">
          <CheckCircle2 className="h-4 w-4" />
          {savedNotice}
        </div>
      )}

      <GlowCard className="p-5">
        <div className="flex items-start gap-3">
          <Database className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
          <div className="text-xs text-[#A3A3A3] space-y-1">
            <p className="font-semibold text-white">Storage &amp; Runtime Status</p>
            <p>
              Backend: <span className="font-mono text-blue-400 font-medium">{storage?.backend}</span> ({storage?.file})
            </p>
            <p className="text-[#A3A3A3]">{storage?.note}</p>
            <p>
              Gemini Server Key:{" "}
              <span className={geminiConfigured ? "text-emerald-400 font-semibold" : "text-rose-400 font-semibold"}>
                {geminiConfigured ? "Configured on server" : "Missing on server"}
              </span>
            </p>
          </div>
        </div>
      </GlowCard>

      <GlowCard className="p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Compass className="h-5 w-5 text-[#8B5CF6]" />
            <div>
              <p className="text-xs font-semibold text-white">
                Browser Environment &amp; Personal Edge Diagnostics
              </p>
              <p className="text-[11px] text-[#A3A3A3]">
                Live status of Microsoft Edge detection, loopback CDP connectivity, profile locks, and session continuity.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadBrowserDiagnostics()}
            disabled={diagLoading}
            className="btn-secondary !px-3 !py-1.5 text-[11px] disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${diagLoading ? "animate-spin" : ""}`} />
            {diagLoading ? "Checking..." : "Check My Edge"}
          </button>
        </div>

        {!browserDiag ? (
          <p className="text-[11px] text-[#A3A3A3]">
            {diagLoading ? "Probing browser environment..." : "Browser diagnostics unavailable."}
          </p>
        ) : (
          <div className="space-y-3 text-[11px]">
            <div className="grid gap-2.5 sm:grid-cols-2">
              <div className="rounded-xl border border-[#525252]/40 bg-[#000000]/45 p-3 space-y-1">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                  Runtime &amp; Edge Install
                </p>
                <p className="text-white">
                  Mode:{" "}
                  <span className="font-mono text-blue-300">{browserDiag.execution_mode}</span>{" "}
                  ({browserDiag.platform})
                </p>
                <p className="text-white">
                  Edge Installed:{" "}
                  <span
                    className={
                      browserDiag.edge_installation?.installed
                        ? "font-semibold text-emerald-400"
                        : "font-semibold text-amber-300"
                    }
                  >
                    {browserDiag.edge_installation?.installed ? "Detected" : "Not detected"}
                  </span>
                </p>
                {browserDiag.edge_installation?.executable_path && (
                  <p className="truncate font-mono text-[10px] text-[#A3A3A3]">
                    {browserDiag.edge_installation.executable_path}
                  </p>
                )}
              </div>

              <div className="rounded-xl border border-[#525252]/40 bg-[#000000]/45 p-3 space-y-1">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                  Connection &amp; Continuity
                </p>
                <p className="text-white">
                  Edge CDP:{" "}
                  <span
                    className={
                      browserDiag.edge_cdp?.reachable
                        ? "font-semibold text-emerald-400"
                        : "font-semibold text-rose-300"
                    }
                  >
                    {browserDiag.edge_cdp?.reachable ? "Connected" : "Not attached"}
                  </span>
                </p>
                <p className="text-white">
                  Active Sessions:{" "}
                  <span className="font-mono text-[#D4D4D4]">
                    {browserDiag.session_continuity?.active_sessions ?? 0} total •{" "}
                    {browserDiag.session_continuity?.persistent_sessions ?? 0} persistent •{" "}
                    {browserDiag.session_continuity?.cdp_attached_sessions ?? 0} CDP
                  </span>
                </p>
                <p className="text-white">
                  Profiles:{" "}
                  <span className="font-mono text-[#D4D4D4]">
                    {browserDiag.profiles?.length ?? 0} found
                    {browserDiag.any_profile_locked ? " (locked)" : ""}
                  </span>
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-2 font-mono text-[10px]">
              <span className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                Managed Browser: Ready
              </span>
              <span
                className={`rounded-lg border px-2 py-0.5 ${
                  browserDiag.available_modes?.my_edge
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-200"
                }`}
              >
                My Edge (CDP): {browserDiag.available_modes?.my_edge ? "Ready" : "Unavailable"}
              </span>
              <span
                className={`rounded-lg border px-2 py-0.5 ${
                  browserDiag.available_modes?.my_edge_dedicated_fallback
                    ? "border-blue-500/40 bg-blue-500/10 text-blue-200"
                    : "border-[#525252]/50 bg-[#171717] text-[#A3A3A3]"
                }`}
              >
                Dedicated Edge Fallback:{" "}
                {browserDiag.available_modes?.my_edge_dedicated_fallback ? "Available" : "Local Only"}
              </span>
              <span className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                Workspace APIs: Independent
              </span>
            </div>

            {Array.isArray(browserDiag.warnings) && browserDiag.warnings.length > 0 && (
              <div className="space-y-1 rounded-xl border border-amber-500/30 bg-amber-950/20 p-3 text-amber-200">
                {browserDiag.warnings.map((w, idx) => (
                  <p key={idx} className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>{w}</span>
                  </p>
                ))}
                {Array.isArray(browserDiag.recovery_instructions) &&
                  browserDiag.recovery_instructions.slice(0, 2).map((step, idx) => (
                    <p key={`r-${idx}`} className="pl-5 font-mono text-[10px] text-amber-100/85">
                      {step}
                    </p>
                  ))}
              </div>
            )}
          </div>
        )}
      </GlowCard>

      <GlowCard className="p-5">
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">Gemini Model</label>
              <input
                type="text"
                value={settings.model_name}
                onChange={(e) => setSettings({ ...settings, model_name: e.target.value })}
                className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white outline-none focus:border-[#3B82F6]"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">Max Steps per Task</label>
              <input
                type="number"
                min={3}
                max={40}
                value={settings.max_steps}
                onChange={(e) => setSettings({ ...settings, max_steps: Number(e.target.value) })}
                className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white outline-none focus:border-[#3B82F6]"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">Step Timeout (ms)</label>
              <input
                type="number"
                min={5000}
                max={60000}
                step={1000}
                value={settings.step_timeout_ms}
                onChange={(e) => setSettings({ ...settings, step_timeout_ms: Number(e.target.value) })}
                className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white outline-none focus:border-[#3B82F6]"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">
                Task Timeout (ms) —{" "}
                <span className="font-mono text-blue-400">
                  {Math.round((settings.task_timeout_ms || 600000) / 1000)}s (
                  {((settings.task_timeout_ms || 600000) / 60000).toFixed(
                    (settings.task_timeout_ms || 600000) % 60000 === 0 ? 0 : 1
                  )}{" "}
                  min)
                </span>
              </label>
              <input
                type="number"
                min={30000}
                max={3600000}
                step={10000}
                value={settings.task_timeout_ms}
                onChange={(e) => setSettings({ ...settings, task_timeout_ms: Number(e.target.value) })}
                className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white outline-none focus:border-[#3B82F6]"
              />
              {timeoutConfig?.task_timeout_env_set && (
                <p className="mt-1 text-[10px] text-amber-300">
                  Server env <span className="font-mono">TASK_TIMEOUT_MS</span> is overriding the active timeout ({Math.round(timeoutConfig.effective_env_task_timeout_ms / 1000)}s).
                </p>
              )}
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">Max Concurrent Sessions</label>
              <input
                type="number"
                min={1}
                max={3}
                value={settings.max_concurrent_sessions}
                onChange={(e) => setSettings({ ...settings, max_concurrent_sessions: Number(e.target.value) })}
                className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white outline-none focus:border-[#3B82F6]"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">History Retention (days)</label>
              <input
                type="number"
                min={1}
                max={365}
                value={settings.retention_days}
                onChange={(e) => setSettings({ ...settings, retention_days: Number(e.target.value) })}
                className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white outline-none focus:border-[#3B82F6]"
              />
            </div>
          </div>

          <div className="space-y-2.5 border-t border-[#525252]/40 pt-4 text-xs text-white">
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.capture_screenshots}
                onChange={(e) => setSettings({ ...settings, capture_screenshots: e.target.checked })}
                className="h-4 w-4 rounded accent-[#3B82F6]"
              />
              Capture real PNG screenshots at every step
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.require_approval_for_writes}
                onChange={(e) => setSettings({ ...settings, require_approval_for_writes: e.target.checked })}
                className="h-4 w-4 rounded accent-[#3B82F6]"
              />
              Require human approval before consequential writes / submissions
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.block_private_networks}
                onChange={(e) => setSettings({ ...settings, block_private_networks: e.target.checked })}
                className="h-4 w-4 rounded accent-[#3B82F6]"
              />
              Block private/internal IP ranges (SSRF guard; same-origin /demo remains allowed)
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#525252]/40 pt-4">
            <button
              type="button"
              onClick={handlePurge}
              className="btn-destructive !px-3.5 !py-2 text-xs"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Purge Expired History
            </button>
            <button
              type="submit"
              disabled={saving}
              className="btn-primary !px-5 !py-2 text-xs disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? "Saving..." : "Save Settings"}
            </button>
          </div>
        </form>
      </GlowCard>
    </div>
  );
}
