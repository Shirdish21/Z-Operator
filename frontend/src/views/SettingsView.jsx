import React, { useEffect, useState } from "react";
import { Save, Trash2, Database, CheckCircle2 } from "lucide-react";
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
