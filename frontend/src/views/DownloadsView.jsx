import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Download,
  FolderOpen,
  HardDriveDownload,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
  FileText,
  Image as ImageIcon,
  FileSpreadsheet,
  Archive,
  File,
  RotateCcw,
  Plus,
  AlertTriangle,
  Copy,
  Check,
} from "lucide-react";
import GlowCard from "../components/GlowCard.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import { apiFetch, downloadProtectedFile } from "../api.js";
import {
  BRIDGE_BASE_URL,
  checkLocalBridgeHealth,
  clearNativeFolder,
  downloadViaBrowserFallback,
  getBridgePairingToken,
  getCachedBridgeConfig,
  getCurrentOriginInfo,
  getNativeFolderName,
  isNativeFolderPickerSupported,
  pickNativeLocalFolder,
  setBridgePairingToken,
  transferDownloadViaBridge,
  transferDownloadViaNativeFolder,
  verifyAndConnectBridge,
} from "../localBridge.js";

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getCategoryIcon(category) {
  if (category === "image") return ImageIcon;
  if (category === "spreadsheet") return FileSpreadsheet;
  if (category === "pdf" || category === "document" || category === "report") return FileText;
  if (category === "archive") return Archive;
  return File;
}

export default function DownloadsView({ onOpenTask }) {
  const [downloads, setDownloads] = useState([]);
  const [statusFilter, setStatusFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [bridgeHealth, setBridgeHealth] = useState({ running: false, checked: false, error: "" });
  const [tokenInput, setTokenInput] = useState(() => getBridgePairingToken());
  const [bridgeConfig, setBridgeConfig] = useState(() => getCachedBridgeConfig());
  const [connecting, setConnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [bridgeMessage, setBridgeMessage] = useState("");
  const [bridgeError, setBridgeError] = useState("");
  const [nativeFolderName, setNativeFolderName] = useState(() => getNativeFolderName());
  const [copiedCmd, setCopiedCmd] = useState(false);

  const [defaultFolder, setDefaultFolder] = useState("Downloads");
  const [customSubfolder, setCustomSubfolder] = useState("");
  const [defaultDuplicatePolicy, setDefaultDuplicatePolicy] = useState("rename");

  const [newUrl, setNewUrl] = useState("");
  const [newFilename, setNewFilename] = useState("");
  const [newRequireApproval, setNewRequireApproval] = useState(true);
  const [queueing, setQueueing] = useState(false);

  const [busyId, setBusyId] = useState(null);
  const [liveProgress, setLiveProgress] = useState({});
  const [backendError, setBackendError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const pollFailCountRef = useRef(0);
  const originInfo = getCurrentOriginInfo();
  const nativeSupported = isNativeFolderPickerSupported();
  const customOriginCmd = originInfo.origin
    ? `node z-operator-bridge.mjs --allow-origin="${originInfo.origin}"`
    : "node z-operator-bridge.mjs";

  const computeDestination = () => {
    const cleanSub = customSubfolder
      .replace(/\\/g, "/")
      .split("/")
      .map((s) => s.trim())
      .filter((s) => s && s !== "." && s !== "..")
      .join("/");
    return cleanSub ? `${defaultFolder}/${cleanSub}` : defaultFolder;
  };

  const loadDownloads = useCallback(async ({ silent = false } = {}) => {
    try {
      const data = await apiFetch("/api/downloads");
      setDownloads(Array.isArray(data) ? data : []);
      pollFailCountRef.current = 0;
      setBackendError("");
      return true;
    } catch (err) {
      pollFailCountRef.current += 1;
      const msg =
        err?.message || "Could not load downloads from the Z-Operator backend (/api/downloads).";
      if (!silent || pollFailCountRef.current <= 2) {
        setBackendError(msg);
      }
      return false;
    }
  }, []);

  const refreshHealth = useCallback(async ({ showOfflineError = false } = {}) => {
    const status = await checkLocalBridgeHealth();
    setBridgeHealth({ ...status, checked: true });
    if (!status.running) {
      setBridgeConfig(null);
      if (showOfflineError && status.error) {
        setBridgeError(status.error);
      }
      return status;
    }

    // If companion is alive and user already has a token in memory, re-verify automatically
    const savedToken = getBridgePairingToken();
    if (savedToken) {
      try {
        const cfg = await verifyAndConnectBridge(savedToken);
        setBridgeConfig(cfg);
        setBridgeError("");
      } catch (err) {
        setBridgeConfig(null);
        if (showOfflineError) {
          setBridgeError(err.message || "Could not re-verify the local companion pairing token.");
        }
      }
    } else if (showOfflineError) {
      setBridgeError("");
      setBridgeMessage(
        `Local companion detected on ${BRIDGE_BASE_URL}. Paste the Pairing Token from its console window and click Verify & Connect.`
      );
    }
    return status;
  }, []);

  const handleRefreshAll = async () => {
    setRefreshing(true);
    setError("");
    setBridgeMessage("");
    try {
      await Promise.all([
        loadDownloads({ silent: false }),
        refreshHealth({ showOfflineError: true }),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    let active = true;
    let timer = null;
    void loadDownloads({ silent: false });
    void refreshHealth({ showOfflineError: false });

    const scheduleNext = () => {
      if (!active) return;
      // Exponential backoff when backend returns 502/503/504 (up to 30s)
      const delay = Math.min(30000, 3500 * Math.max(1, Math.min(8, pollFailCountRef.current + 1)));
      timer = setTimeout(async () => {
        if (!active) return;
        await loadDownloads({ silent: true });
        scheduleNext();
      }, delay);
    };
    scheduleNext();

    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [loadDownloads, refreshHealth]);

  const handleConnectBridge = async (e) => {
    e.preventDefault();
    setConnecting(true);
    setBridgeError("");
    setBridgeMessage("");
    try {
      const cfg = await verifyAndConnectBridge(tokenInput);
      setBridgeConfig(cfg);
      setBridgeHealth({ running: true, checked: true, platform: cfg.platform, endpoint: `${BRIDGE_BASE_URL}/config` });
      setBridgeMessage(
        `Connected to local companion (${cfg.platform}). Allowed folders: ${(cfg.allowed_folders || []).join(", ")}.`
      );
    } catch (err) {
      setBridgeConfig(null);
      setBridgeError(
        err?.message ||
          `Could not verify token with the local companion at ${BRIDGE_BASE_URL}/config.`
      );
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnectBridge = () => {
    setBridgePairingToken("");
    setTokenInput("");
    setBridgeConfig(null);
    setBridgeError("");
    setBridgeMessage("Disconnected pairing token from memory.");
  };

  const handlePickNativeFolder = async () => {
    setBridgeError("");
    setBridgeMessage("");
    try {
      const chosen = await pickNativeLocalFolder();
      if (chosen) {
        setNativeFolderName(chosen);
        setBridgeMessage(
          `Direct folder saving enabled: "${chosen}". Files will save straight into this Windows folder with SHA-256 verification (no companion port needed).`
        );
      }
    } catch (err) {
      setBridgeError(err?.message || "Could not select a local folder.");
    }
  };

  const handleClearNativeFolder = () => {
    clearNativeFolder();
    setNativeFolderName("");
    setBridgeMessage("Cleared selected local folder.");
  };

  const handleCopyCustomCmd = async () => {
    try {
      await navigator.clipboard.writeText(customOriginCmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleQueueUrl = async (e) => {
    e.preventDefault();
    if (!newUrl.trim() || queueing) return;
    setQueueing(true);
    setError("");
    setNotice("");
    try {
      await apiFetch("/api/downloads", {
        method: "POST",
        body: {
          url: newUrl.trim(),
          filename: newFilename.trim() || undefined,
          destination_folder: computeDestination(),
          duplicate_policy: defaultDuplicatePolicy,
          require_approval: newRequireApproval,
        },
      });
      setNewUrl("");
      setNewFilename("");
      setNotice(
        newRequireApproval
          ? "Download queued for your approval."
          : "Download started on the server."
      );
      await loadDownloads();
    } catch (err) {
      setError(err.message || "Failed to queue download.");
    } finally {
      setQueueing(false);
    }
  };

  const handleDecision = async (rec, decision) => {
    setBusyId(rec.id);
    setError("");
    setNotice("");
    try {
      await apiFetch(`/api/downloads/${encodeURIComponent(rec.id)}/approve`, {
        method: "POST",
        body: {
          decision,
          destination_folder: computeDestination(),
          duplicate_policy: defaultDuplicatePolicy,
        },
      });
      setNotice(
        decision === "approve"
          ? `Approved "${rec.filename}" → ${computeDestination()}`
          : `Rejected "${rec.filename}"`
      );
      await loadDownloads();
    } catch (err) {
      setError(err.message || "Failed to update approval.");
    } finally {
      setBusyId(null);
    }
  };

  const handleTransferToPc = async (rec) => {
    setBusyId(rec.id);
    setError("");
    setNotice("");
    try {
      const dest = computeDestination();
      if (bridgeConfig && getBridgePairingToken()) {
        setLiveProgress((p) => ({ ...p, [rec.id]: 5 }));
        const res = await transferDownloadViaBridge(rec, {
          destinationFolder: dest,
          duplicatePolicy: defaultDuplicatePolicy,
          onProgress: (pct) => setLiveProgress((p) => ({ ...p, [rec.id]: pct })),
        });
        if (res.bridge?.status === "skipped") {
          setNotice(`Skipped "${res.bridge.filename}" (duplicate already exists in ${dest}).`);
        } else {
          setNotice(`Saved "${res.bridge?.filename || rec.filename}" to ${res.bridge?.local_path || dest}`);
        }
        await loadDownloads();
        return;
      }

      if (nativeFolderName) {
        setLiveProgress((p) => ({ ...p, [rec.id]: 5 }));
        const res = await transferDownloadViaNativeFolder(rec, {
          destinationFolder: dest,
          duplicatePolicy: defaultDuplicatePolicy,
          onProgress: (pct) => setLiveProgress((p) => ({ ...p, [rec.id]: pct })),
        });
        if (res.bridge?.status === "skipped") {
          setNotice(`Skipped "${res.bridge.filename}" (duplicate already exists in ${nativeFolderName}).`);
        } else {
          setNotice(`Saved "${res.bridge?.filename || rec.filename}" to ${res.bridge?.local_path || nativeFolderName}`);
        }
        await loadDownloads();
        return;
      }

      await downloadViaBrowserFallback(rec);
      setNotice(
        `No local companion or folder selected — downloaded "${rec.filename}" via your browser instead.`
      );
    } catch (err) {
      setError(
        `${err.message || "Local transfer failed."} You can still use Browser Download as a fallback.`
      );
      await loadDownloads();
    } finally {
      setLiveProgress((p) => {
        const next = { ...p };
        delete next[rec.id];
        return next;
      });
      setBusyId(null);
    }
  };

  const handleBrowserFallback = async (rec) => {
    setBusyId(rec.id);
    setError("");
    try {
      await downloadViaBrowserFallback(rec);
      setNotice(`Started browser download for "${rec.filename}".`);
    } catch (err) {
      setError(err.message || "Browser download failed.");
    } finally {
      setBusyId(null);
    }
  };

  const handleRetry = async (rec) => {
    setBusyId(rec.id);
    setError("");
    try {
      await apiFetch(`/api/downloads/${encodeURIComponent(rec.id)}/retry`, { method: "POST" });
      await loadDownloads();
    } catch (err) {
      setError(err.message || "Retry failed.");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (rec) => {
    setBusyId(rec.id);
    setError("");
    try {
      await apiFetch(`/api/downloads/${encodeURIComponent(rec.id)}`, { method: "DELETE" });
      await loadDownloads();
    } catch (err) {
      setError(err.message || "Delete failed.");
    } finally {
      setBusyId(null);
    }
  };

  const handleDownloadCompanionFile = async (kind, fallbackName) => {
    setError("");
    try {
      await downloadProtectedFile(`/api/downloads/companion/${kind}`, fallbackName);
    } catch (err) {
      setBackendError(err.message || `Failed to download ${fallbackName} from the Z-Operator backend.`);
    }
  };

  const allowedFolders = bridgeConfig?.allowed_folders || ["Downloads", "Documents", "Desktop"];
  const hasDirectSave = Boolean(bridgeConfig || nativeFolderName);
  const filtered = downloads.filter((d) => {
    if (statusFilter !== "all" && d.status !== statusFilter) return false;
    if (categoryFilter !== "all" && d.file_category !== categoryFilter) return false;
    return true;
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-white">
            Downloads &amp; Local Bridge
          </h2>
          <p className="text-xs text-[#A3A3A3]">
            Approve website files and save them directly to your Windows folder using the local companion, direct browser folder access, or standard browser download fallback.
          </p>
        </div>
        <button
          type="button"
          disabled={refreshing}
          onClick={() => {
            void handleRefreshAll();
          }}
          className="btn-secondary !px-3 !py-1.5 text-xs disabled:opacity-60"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          {refreshing ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      {/* Distinct Backend API Error Banner */}
      {backendError && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-950/25 px-4 py-3 text-xs text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="space-y-0.5">
            <p className="font-semibold text-amber-100">Z-Operator Backend Issue</p>
            <p className="text-amber-200/90">{backendError}</p>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/25 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/20 px-4 py-2.5 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {/* Local Companion Bridge Card */}
      <GlowCard className="p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <HardDriveDownload className="h-5 w-5 text-[#3B82F6]" />
            <div>
              <h3 className="text-sm font-semibold text-white">
                Windows Local Download Target
              </h3>
              <p className="text-[11px] text-[#A3A3A3]">
                Companion endpoint: <span className="font-mono text-white">{BRIDGE_BASE_URL}</span> (localhost only — never exposed to the public internet).
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[10px] font-semibold uppercase ${
                bridgeConfig
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                  : nativeFolderName
                    ? "border-teal-500/40 bg-teal-500/15 text-teal-300"
                    : bridgeHealth.running
                      ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                      : "border-[#525252] bg-[#000000]/60 text-[#A3A3A3]"
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {bridgeConfig
                ? "Companion Paired"
                : nativeFolderName
                  ? `Direct Folder: ${nativeFolderName}`
                  : bridgeHealth.running
                    ? "Detected (Needs Token)"
                    : "Offline — Browser Fallback Active"}
            </span>
          </div>
        </div>

        {/* Option 1: Direct Browser Folder Selection (works over HTTPS without localhost port) */}
        <div className="rounded-xl border border-[#525252]/40 bg-[#000000]/45 p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5 max-w-xl">
            <p className="text-xs font-semibold text-white">
              Option A — Direct Browser Folder Access (Recommended for HTTPS)
            </p>
            <p className="text-[11px] text-[#A3A3A3]">
              Pick your Windows Downloads folder directly in Chrome or Edge. Saves securely with SHA-256 verification and duplicate handling — no localhost companion or firewall setup required.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {nativeFolderName ? (
              <button
                type="button"
                onClick={handleClearNativeFolder}
                className="btn-secondary !px-3 !py-1.5 text-xs"
              >
                Clear Folder ({nativeFolderName})
              </button>
            ) : (
              <button
                type="button"
                onClick={handlePickNativeFolder}
                disabled={!nativeSupported}
                className="btn-success !px-3 !py-1.5 text-xs font-semibold disabled:opacity-50"
                title={
                  nativeSupported
                    ? "Choose your Windows Downloads folder directly"
                    : "Requires desktop Chrome or Edge"
                }
              >
                <FolderOpen className="h-3.5 w-3.5" />
                Choose Local Folder
              </button>
            )}
          </div>
        </div>

        {/* Option 2: Windows Local Companion Service */}
        <div className="space-y-3 border-t border-[#525252]/30 pt-3.5">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
            Option B — Windows Local Companion Service (Port 47821)
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleDownloadCompanionFile("script", "z-operator-bridge.mjs")}
              className="btn-secondary !px-3 !py-1.5 text-xs"
            >
              <Download className="h-3.5 w-3.5" />
              z-operator-bridge.mjs
            </button>
            <button
              type="button"
              onClick={() => handleDownloadCompanionFile("bat", "start-windows.bat")}
              className="btn-secondary !px-3 !py-1.5 text-xs"
            >
              <Download className="h-3.5 w-3.5" />
              start-windows.bat
            </button>
            <button
              type="button"
              onClick={() => handleDownloadCompanionFile("readme", "README.md")}
              className="btn-secondary !px-3 !py-1.5 text-xs"
            >
              <FileText className="h-3.5 w-3.5" />
              Setup Guide (README)
            </button>
          </div>

          <form onSubmit={handleConnectBridge} className="grid gap-2.5 sm:grid-cols-4">
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Paste Pairing Token from local console..."
              className="sm:col-span-3 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
            />
            {bridgeConfig ? (
              <button
                type="button"
                onClick={handleDisconnectBridge}
                className="btn-destructive !px-3 !py-2 text-xs font-semibold"
              >
                Disconnect
              </button>
            ) : (
              <button
                type="submit"
                disabled={connecting || !tokenInput.trim()}
                className="btn-primary !px-3 !py-2 text-xs font-semibold disabled:opacity-50"
              >
                {connecting ? "Verifying..." : "Verify & Connect"}
              </button>
            )}
          </form>

          {bridgeError && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-950/20 px-3.5 py-2.5 text-xs text-rose-200 space-y-1.5">
              <p className="font-semibold text-rose-100">Local Companion Connection Failure</p>
              <p className="text-rose-200/90 leading-relaxed">{bridgeError}</p>
              {originInfo.isHttps && (
                <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-[#A3A3A3]">
                  <span>Custom domain flag:</span>
                  <code className="rounded bg-[#000000]/70 px-2 py-0.5 font-mono text-white">
                    {customOriginCmd}
                  </code>
                  <button
                    type="button"
                    onClick={handleCopyCustomCmd}
                    className="inline-flex items-center gap-1 rounded border border-[#525252]/60 bg-[#262626] px-2 py-0.5 text-[10px] text-white hover:border-[#3B82F6]"
                  >
                    {copiedCmd ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                    {copiedCmd ? "Copied" : "Copy"}
                  </button>
                </div>
              )}
            </div>
          )}
          {bridgeMessage && <p className="text-xs text-emerald-300">{bridgeMessage}</p>}
          {!bridgeError && !bridgeHealth.running && originInfo.isHttps && originInfo.inIframe && (
            <p className="text-[11px] text-[#A3A3A3]">
              Running inside an embedded HTTPS preview frame — some browsers block localhost access from iframes. Use <strong className="text-white">Choose Local Folder</strong> (above), open Z-Operator in its own browser tab, or use standard <strong className="text-white">Browser Download</strong>.
            </p>
          )}
        </div>

        {/* Destination & Duplicate Preferences */}
        <div className="grid gap-3 border-t border-[#525252]/40 pt-3.5 sm:grid-cols-3">
          <label className="space-y-1 text-xs">
            <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
              <FolderOpen className="h-3 w-3" />
              Destination Folder
            </span>
            <select
              value={defaultFolder}
              onChange={(e) => setDefaultFolder(e.target.value)}
              className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 text-xs text-white outline-none focus:border-[#3B82F6]"
            >
              {allowedFolders.map((f) => (
                <option key={f} value={f} className="bg-[#262626] text-white">
                  {f}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
              Optional Subfolder
            </span>
            <input
              value={customSubfolder}
              onChange={(e) => setCustomSubfolder(e.target.value)}
              placeholder="e.g., Z-Operator/Reports"
              className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
              Duplicate Filename Handling
            </span>
            <select
              value={defaultDuplicatePolicy}
              onChange={(e) => setDefaultDuplicatePolicy(e.target.value)}
              className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 text-xs text-white outline-none focus:border-[#3B82F6]"
            >
              <option value="rename" className="bg-[#262626] text-white">
                Rename (file (1).ext)
              </option>
              <option value="skip" className="bg-[#262626] text-white">
                Skip if exists
              </option>
              <option value="overwrite" className="bg-[#262626] text-white">
                Overwrite existing
              </option>
            </select>
          </label>
        </div>
      </GlowCard>

      {/* Queue a Website File Manually */}
      <GlowCard className="p-5 space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-white">
          Queue Website File Download
        </h3>
        <form onSubmit={handleQueueUrl} className="grid gap-2.5 sm:grid-cols-6">
          <input
            required
            type="url"
            value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
            placeholder="https://example.com/document.pdf"
            className="sm:col-span-3 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
          />
          <input
            value={newFilename}
            onChange={(e) => setNewFilename(e.target.value)}
            placeholder="Optional filename"
            className="sm:col-span-2 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
          />
          <button
            type="submit"
            disabled={queueing || !newUrl.trim()}
            className="btn-primary !px-3 !py-2 text-xs font-semibold disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {queueing ? "Adding..." : "Queue"}
          </button>
          <label className="sm:col-span-6 inline-flex items-center gap-2 text-xs text-[#A3A3A3]">
            <input
              type="checkbox"
              checked={newRequireApproval}
              onChange={(e) => setNewRequireApproval(e.target.checked)}
              className="rounded border-[#525252] bg-[#000000]"
            />
            Require my approval before downloading from website
          </label>
        </form>
      </GlowCard>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 text-xs text-white outline-none focus:border-[#3B82F6]"
        >
          <option value="all" className="bg-[#262626]">All Statuses</option>
          <option value="pending_approval" className="bg-[#262626]">Pending Approval</option>
          <option value="downloading" className="bg-[#262626]">Downloading</option>
          <option value="ready" className="bg-[#262626]">Ready</option>
          <option value="transferring" className="bg-[#262626]">Transferring</option>
          <option value="completed" className="bg-[#262626]">Completed</option>
          <option value="skipped" className="bg-[#262626]">Skipped</option>
          <option value="failed" className="bg-[#262626]">Failed</option>
          <option value="rejected" className="bg-[#262626]">Rejected</option>
        </select>
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 text-xs text-white outline-none focus:border-[#3B82F6]"
        >
          <option value="all" className="bg-[#262626]">All File Types</option>
          <option value="pdf" className="bg-[#262626]">PDF</option>
          <option value="image" className="bg-[#262626]">Images</option>
          <option value="document" className="bg-[#262626]">Documents</option>
          <option value="spreadsheet" className="bg-[#262626]">Spreadsheets</option>
          <option value="report" className="bg-[#262626]">Reports</option>
          <option value="archive" className="bg-[#262626]">Archives</option>
          <option value="other" className="bg-[#262626]">Other</option>
        </select>
      </div>

      {/* Downloads Table */}
      <GlowCard className="overflow-hidden">
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 text-center">
            <HardDriveDownload className="mb-2 h-8 w-8 text-[#525252]" />
            <p className="text-sm text-[#A3A3A3]">No downloads queued yet.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#525252]/40 bg-[#000000]/40 text-[10px] uppercase tracking-wider text-[#A3A3A3]">
                <tr>
                  <th className="px-4 py-3">File</th>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Size</th>
                  <th className="px-4 py-3">Progress</th>
                  <th className="px-4 py-3">Destination</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#525252]/30">
                {filtered.map((rec) => {
                  const Icon = getCategoryIcon(rec.file_category);
                  const pct = liveProgress[rec.id] ?? rec.progress ?? 0;
                  const isBusy = busyId === rec.id;
                  return (
                    <tr key={rec.id} className="hover:bg-[#525252]/10 transition-colors">
                      <td className="max-w-[260px] px-4 py-3">
                        <div className="flex items-center gap-2">
                          <Icon className="h-4 w-4 shrink-0 text-[#3B82F6]" />
                          <span className="truncate font-mono text-[11px] text-white" title={rec.filename}>
                            {rec.filename}
                          </span>
                        </div>
                        {rec.local_path && (
                          <p className="mt-0.5 truncate font-mono text-[10px] text-emerald-300/90" title={rec.local_path}>
                            {rec.local_path}
                          </p>
                        )}
                        {rec.error_message && (
                          <p className="mt-0.5 truncate text-[10px] text-rose-300" title={rec.error_message}>
                            {rec.error_message}
                          </p>
                        )}
                        {rec.task_id && onOpenTask && (
                          <button
                            type="button"
                            onClick={() => onOpenTask(rec.task_id)}
                            className="mt-0.5 text-[10px] text-[#A3A3A3] underline hover:text-white"
                          >
                            View Task
                          </button>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span className="rounded-lg border border-[#525252]/40 bg-[#000000]/60 px-2 py-0.5 font-mono text-[10px] uppercase text-[#A3A3A3]">
                          {rec.file_category}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-[#A3A3A3] whitespace-nowrap">
                        {formatBytes(rec.size_bytes)}
                      </td>
                      <td className="w-32 px-4 py-3">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#000000]/80">
                          <div
                            className={`h-full rounded-full transition-all ${
                              rec.status === "failed" || rec.status === "rejected"
                                ? "bg-rose-500"
                                : rec.status === "completed" || rec.status === "ready"
                                  ? "bg-emerald-500"
                                  : "bg-[#3B82F6]"
                            }`}
                            style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
                          />
                        </div>
                        <span className="mt-0.5 block font-mono text-[10px] text-[#A3A3A3]">
                          {pct}%
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-[#A3A3A3] whitespace-nowrap">
                        <div>{rec.destination_folder}</div>
                        <div className="text-[10px] text-[#A3A3A3]/70">
                          dup: {rec.duplicate_policy}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <StatusBadge status={rec.status} />
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {rec.status === "pending_approval" && (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleDecision(rec, "approve")}
                                className="btn-success !px-2.5 !py-1 text-[11px] disabled:opacity-50"
                                title="Approve download"
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                Approve
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleDecision(rec, "reject")}
                                className="btn-destructive !px-2.5 !py-1 text-[11px] disabled:opacity-50"
                                title="Reject download"
                              >
                                <XCircle className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                          {(rec.status === "ready" || rec.status === "completed" || rec.status === "skipped") && (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleTransferToPc(rec)}
                                className="btn-primary !px-2.5 !py-1 text-[11px] disabled:opacity-50"
                                title={
                                  bridgeConfig
                                    ? "Transfer via Local Download Bridge to Windows"
                                    : nativeFolderName
                                      ? `Save directly to "${nativeFolderName}"`
                                      : "Falls back to browser download"
                                }
                              >
                                <HardDriveDownload className="h-3.5 w-3.5" />
                                {bridgeConfig ? "Save to PC" : nativeFolderName ? "Save to Folder" : "Download"}
                              </button>
                              {hasDirectSave && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => handleBrowserFallback(rec)}
                                  className="btn-secondary !px-2 !py-1 text-[11px] disabled:opacity-50"
                                  title="Browser download fallback"
                                >
                                  <Download className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </>
                          )}
                          {rec.status === "failed" && rec.source_url && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleRetry(rec)}
                              className="btn-warning !px-2.5 !py-1 text-[11px] disabled:opacity-50"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              Retry
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleDelete(rec)}
                            className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 p-1.5 text-[#A3A3A3] transition hover:border-rose-500/40 hover:text-rose-400"
                            title="Delete download record"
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
    </div>
  );
}
