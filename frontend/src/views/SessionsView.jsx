import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Monitor,
  RefreshCw,
  Square,
  ArrowLeft,
  RotateCw,
  Send,
  CornerDownLeft,
  ArrowDown,
  ArrowUp,
  Play,
  Hand,
  Pin,
  Link2,
  Power,
  Lock,
  Unlock,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import GlowCard from "../components/GlowCard.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import { apiFetch, fetchProtectedBlobUrl } from "../api.js";

export default function SessionsView({
  onOpenTask,
  preferredSessionId = null,
  onTakeoverTask,
}) {
  const [sessions, setSessions] = useState([]);
  const [browserStatus, setBrowserStatus] = useState(null);
  const [selectedId, setSelectedId] = useState(preferredSessionId || null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [previewError, setPreviewError] = useState("");
  const [navUrl, setNavUrl] = useState("");
  const [isEditingUrl, setIsEditingUrl] = useState(false);
  const [typeText, setTypeText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showCdpPanel, setShowCdpPanel] = useState(false);
  const [cdpUrlInput, setCdpUrlInput] = useState("http://127.0.0.1:9222");
  const [cdpConsent, setCdpConsent] = useState(false);
  const imgRef = useRef(null);
  const lastBlobRef = useRef(null);
  const selectedIdRef = useRef(preferredSessionId || null);
  const editingUrlRef = useRef(false);
  const screenshotInFlightRef = useRef(false);
  const cdpUrlInitializedRef = useRef(false);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    editingUrlRef.current = isEditingUrl;
  }, [isEditingUrl]);

  const clearPreviewBlob = useCallback(() => {
    if (lastBlobRef.current) {
      URL.revokeObjectURL(lastBlobRef.current);
      lastBlobRef.current = null;
    }
    setPreviewUrl(null);
  }, []);

  const loadSessions = useCallback(async () => {
    try {
      const [sessionsResult, statusResult] = await Promise.allSettled([
        apiFetch("/api/sessions"),
        apiFetch("/api/browser/status"),
      ]);
      if (sessionsResult.status === "rejected") {
        throw sessionsResult.reason;
      }
      const list = sessionsResult.value || [];
      setSessions(list);
      if (statusResult.status === "fulfilled" && statusResult.value) {
        setBrowserStatus(statusResult.value);
        if (!cdpUrlInitializedRef.current && statusResult.value.cdp_url) {
          setCdpUrlInput(statusResult.value.cdp_url);
          cdpUrlInitializedRef.current = true;
        }
      }
      setError("");

      if (list.length === 0) {
        selectedIdRef.current = null;
        setSelectedId(null);
        setNavUrl("");
        setPreviewError("");
        clearPreviewBlob();
        return;
      }

      const currentId = selectedIdRef.current;
      let target = list.find((s) => s.id === currentId) || null;
      if (!target && preferredSessionId) {
        target = list.find((s) => s.id === preferredSessionId) || null;
      }
      if (!target) {
        target = list[0];
      }

      if (target.id !== currentId) {
        selectedIdRef.current = target.id;
        setSelectedId(target.id);
        if (!editingUrlRef.current) {
          setNavUrl(target.current_url || "");
        }
      } else if (!editingUrlRef.current && target.current_url) {
        setNavUrl((prev) => (prev === target.current_url ? prev : target.current_url));
      }
    } catch (err) {
      setError(err.message || "Failed to load browser sessions.");
    }
  }, [clearPreviewBlob, preferredSessionId]);

  // Honor newly preferred session (e.g., user clicked Take Over or Open Live Browser)
  useEffect(() => {
    if (!preferredSessionId) return;
    if (preferredSessionId !== selectedIdRef.current) {
      selectedIdRef.current = preferredSessionId;
      setSelectedId(preferredSessionId);
      setPreviewError("");
      clearPreviewBlob();
    }
    void loadSessions();
  }, [preferredSessionId, clearPreviewBlob, loadSessions]);

  const refreshScreenshot = useCallback(async (sessionId) => {
    if (!sessionId || screenshotInFlightRef.current) return;
    screenshotInFlightRef.current = true;
    try {
      const blobUrl = await fetchProtectedBlobUrl(
        `/api/sessions/${encodeURIComponent(sessionId)}/screenshot?t=${Date.now()}`
      );
      if (selectedIdRef.current !== sessionId) {
        URL.revokeObjectURL(blobUrl);
        return;
      }
      if (lastBlobRef.current) URL.revokeObjectURL(lastBlobRef.current);
      lastBlobRef.current = blobUrl;
      setPreviewUrl(blobUrl);
      setPreviewError("");
    } catch (err) {
      if (selectedIdRef.current === sessionId) {
        const msg = err instanceof Error ? err.message : "Failed to capture live viewport.";
        setPreviewError(msg);
      }
    } finally {
      screenshotInFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    void loadSessions();
    const id = setInterval(() => {
      void loadSessions();
    }, 3000);
    return () => {
      clearInterval(id);
      if (lastBlobRef.current) {
        URL.revokeObjectURL(lastBlobRef.current);
        lastBlobRef.current = null;
      }
    };
  }, [loadSessions]);

  useEffect(() => {
    if (!selectedId) {
      clearPreviewBlob();
      setPreviewError("");
      return;
    }
    void refreshScreenshot(selectedId);
    const id = setInterval(() => {
      void refreshScreenshot(selectedId);
    }, 2200);
    return () => clearInterval(id);
  }, [selectedId, refreshScreenshot, clearPreviewBlob]);

  const activeSession = sessions.find((s) => s.id === selectedId) || null;

  const sendAction = async (payload) => {
    if (!activeSession) return;
    setBusy(true);
    setError("");
    try {
      const res = await apiFetch(
        `/api/sessions/${encodeURIComponent(activeSession.id)}/action`,
        { method: "POST", body: payload }
      );
      if (res?.url) setNavUrl(res.url);
      await refreshScreenshot(activeSession.id);
      await loadSessions();
    } catch (err) {
      setError(err.message || "Manual browser action failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleImageClick = (e) => {
    if (!imgRef.current || !activeSession) return;
    const rect = imgRef.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const naturalW = imgRef.current.naturalWidth || 1280;
    const naturalH = imgRef.current.naturalHeight || 800;
    const x = Math.round(((e.clientX - rect.left) / rect.width) * naturalW);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * naturalH);
    sendAction({ type: "click_xy", x, y });
  };

  const handleTerminate = async (sessionId) => {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/terminate`, {
        method: "POST",
      });
      if (res?.disconnected_only) {
        setNotice("Disconnected from external Edge instance without closing your browser.");
      }
      if (selectedIdRef.current === sessionId) {
        selectedIdRef.current = null;
        setSelectedId(null);
        clearPreviewBlob();
      }
      await loadSessions();
    } catch (err) {
      setError(err.message || "Failed to terminate session.");
    } finally {
      setBusy(false);
    }
  };

  const handleToggleKeepOpen = async (session) => {
    if (!session || !session.persistent) return;
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const next = !(session.keep_browser_open !== false);
      await apiFetch(`/api/sessions/${encodeURIComponent(session.id)}/keep-open`, {
        method: "POST",
        body: { keep_browser_open: next },
      });
      setNotice(
        next
          ? "Keep Browser Open enabled. Edge stays open when tasks finish."
          : "Keep Browser Open disabled. Idle cleanup may close the managed browser."
      );
      await loadSessions();
    } catch (err) {
      setError(err.message || "Failed to update Keep Browser Open setting.");
    } finally {
      setBusy(false);
    }
  };

  const handleCloseBrowser = async (session) => {
    if (!session) return;
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(session.id)}/close`, {
        method: "POST",
        body: {},
      });
      setNotice(
        res?.message ||
          (res?.disconnected_only
            ? "Disconnected from external Edge instance without closing your browser."
            : "Browser closed cleanly.")
      );
      if (selectedIdRef.current === session.id) {
        selectedIdRef.current = null;
        setSelectedId(null);
        clearPreviewBlob();
      }
      await loadSessions();
    } catch (err) {
      setError(err.message || "Failed to close browser session.");
    } finally {
      setBusy(false);
    }
  };

  const handleReconnect = async () => {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const res = await apiFetch("/api/sessions/reconnect", {
        method: "POST",
        body: {},
      });
      if (res?.session?.id) {
        selectedIdRef.current = res.session.id;
        setSelectedId(res.session.id);
        setNavUrl(res.session.current_url || "");
        setPreviewError("");
        clearPreviewBlob();
      }
      setNotice("Connected to persistent local browser session.");
      await loadSessions();
    } catch (err) {
      setError(err.message || "Failed to reconnect persistent browser.");
    } finally {
      setBusy(false);
    }
  };

  const handleConnectCdp = async (e) => {
    e.preventDefault();
    if (!cdpConsent) {
      setError("Please confirm the consent checkbox before connecting to a running Edge window.");
      return;
    }
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const res = await apiFetch("/api/sessions/connect-cdp", {
        method: "POST",
        body: {
          cdp_url: cdpUrlInput.trim(),
          user_consent: true,
        },
      });
      if (res?.session?.id) {
        selectedIdRef.current = res.session.id;
        setSelectedId(res.session.id);
        setNavUrl(res.session.current_url || "");
        setPreviewError("");
        clearPreviewBlob();
      }
      setNotice(
        "Attached to running Edge over loopback CDP. Disconnecting will leave your Edge window open."
      );
      setShowCdpPanel(false);
      await loadSessions();
    } catch (err) {
      setError(err.message || "Failed to connect to running Edge via CDP.");
    } finally {
      setBusy(false);
    }
  };

  const getOwnershipLabel = (session) => {
    if (!session) return "Cloud Chromium";
    if (session.ownership === "external_cdp") return "External CDP";
    if (session.ownership === "managed_persistent" || session.persistent) return "Persistent Edge";
    return "Cloud Chromium";
  };

  const isLocalMode = browserStatus?.execution_mode === "local";
  const cdpCommandExample = `msedge.exe --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --user-data-dir="${
    browserStatus?.profile_dir || "data/browser-profile/z-operator-edge"
  }"`;

  const handleTakeover = async (taskId) => {
    if (!taskId) return;
    setError("");
    setBusy(true);
    try {
      if (onTakeoverTask) {
        await onTakeoverTask(taskId);
      } else {
        await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/takeover`, {
          method: "POST",
        });
      }
      await loadSessions();
    } catch (err) {
      setError(err.message || "Failed to take over browser session.");
    } finally {
      setBusy(false);
    }
  };

  const handleReturnControl = async (taskId) => {
    if (!taskId) return;
    setError("");
    setBusy(true);
    try {
      const res = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/return-control`, {
        method: "POST",
      });
      if (res?.current_url) setNavUrl(res.current_url);
      if (res?.resumed === false && res?.challenge) {
        setError(`Still paused for verification: ${res.challenge}`);
      }
      await loadSessions();
    } catch (err) {
      setError(err.message || "Failed to return control.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-white">Browser Sessions</h2>
          <p className="text-xs text-[#A3A3A3]">
            Inspect active browser instances, tabs, and live screenshots. In local Windows mode, your dedicated Edge session stays open across tasks for seamless manual browsing.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isLocalMode && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleReconnect()}
                className="btn-secondary !px-3 !py-1.5 text-xs disabled:opacity-50"
              >
                <RotateCw className="h-3.5 w-3.5" />
                Reconnect Browser
              </button>
              <button
                type="button"
                onClick={() => setShowCdpPanel((prev) => !prev)}
                className="btn-secondary !px-3 !py-1.5 text-xs"
              >
                <Link2 className="h-3.5 w-3.5" />
                Connect Running Edge (CDP)
                {showCdpPanel ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void loadSessions()}
            className="btn-secondary !px-3 !py-1.5 text-xs"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {isLocalMode && showCdpPanel && (
        <GlowCard className="space-y-3 border border-[#3B82F6]/30 p-4">
          <div>
            <h3 className="text-sm font-semibold text-white">
              Attach to Running Microsoft Edge (Loopback CDP)
            </h3>
            <p className="mt-0.5 text-xs text-[#A3A3A3]">
              Advanced optional mode. Only loopback addresses (127.0.0.1, localhost, ::1) are accepted. Disconnecting detaches Z-Operator without closing your Edge window.
            </p>
          </div>
          <div className="rounded-xl border border-[#525252]/40 bg-[#000000]/70 p-2.5">
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
              Launch Edge with loopback debugging first
            </p>
            <code className="block break-all font-mono text-[11px] text-blue-300">
              {cdpCommandExample}
            </code>
          </div>
          <form onSubmit={handleConnectCdp} className="space-y-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#A3A3A3]">
                Loopback CDP URL
              </label>
              <input
                type="url"
                value={cdpUrlInput}
                onChange={(e) => setCdpUrlInput(e.target.value)}
                placeholder="http://127.0.0.1:9222"
                className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 font-mono text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
                required
              />
            </div>
            <label className="flex items-start gap-2 text-xs text-[#D4D4D4] cursor-pointer">
              <input
                type="checkbox"
                checked={cdpConsent}
                onChange={(e) => setCdpConsent(e.target.checked)}
                className="mt-0.5 rounded border-[#525252] bg-[#000000]"
              />
              <span>
                I understand this lets Z-Operator control tabs in the Edge instance listening on that loopback port, and I consent to attach.
              </span>
            </label>
            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={busy || !cdpConsent}
                className="btn-primary !px-3.5 !py-1.5 text-xs disabled:opacity-50"
              >
                <Link2 className="h-3.5 w-3.5" />
                Connect
              </button>
              <button
                type="button"
                onClick={() => setShowCdpPanel(false)}
                className="btn-secondary !px-3 !py-1.5 text-xs"
              >
                Cancel
              </button>
            </div>
          </form>
        </GlowCard>
      )}

      {browserStatus && isLocalMode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#525252]/40 bg-[#000000]/50 px-3.5 py-2 text-[11px] text-[#A3A3A3]">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span>
              Mode: <strong className="text-white">Local ({browserStatus.browser_runtime})</strong>
            </span>
            {browserStatus.profile_dir && (
              <span className="truncate max-w-md font-mono text-[10px]">
                Profile: {browserStatus.profile_dir}
              </span>
            )}
          </div>
          <span>
            {browserStatus.persistent_session
              ? browserStatus.persistent_session.locked
                ? `Locked by Task ${String(browserStatus.persistent_session.locked_by_task_id || "").slice(0, 8)}`
                : "Idle • Ready for reuse"
              : "No persistent browser running"}
          </span>
        </div>
      )}

      {notice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 px-4 py-2 text-xs text-emerald-300">
          {notice}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 px-4 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      {sessions.length === 0 ? (
        <GlowCard className="flex flex-col items-center justify-center py-14 text-center">
          <Monitor className="mb-2 h-8 w-8 text-[#525252]" />
          <p className="text-sm text-[#A3A3A3]">
            {isLocalMode ? "No active local browser session." : "No active Chromium sessions."}
          </p>
          <p className="mt-1 text-xs text-[#A3A3A3]/70">
            {isLocalMode
              ? "Run a task or click Reconnect Browser to launch your dedicated persistent Edge window."
              : "Sessions appear here live while tasks are running, paused, or in manual takeover."}
          </p>
        </GlowCard>
      ) : (
        <div className="grid gap-5 lg:grid-cols-12">
          <GlowCard className="p-3 lg:col-span-4 space-y-2">
            {sessions.map((s) => (
              <div
                key={s.id}
                onClick={() => {
                  selectedIdRef.current = s.id;
                  setSelectedId(s.id);
                  setNavUrl(s.current_url || "");
                  setPreviewError("");
                  clearPreviewBlob();
                }}
                className={`cursor-pointer rounded-xl border p-3.5 transition ${
                  selectedId === s.id
                    ? "border-[#3B82F6] bg-[#3B82F6]/10 shadow-[0_0_15px_rgba(59,130,246,0.18)]"
                    : "border-[#525252]/40 bg-[#000000]/40 hover:bg-[#525252]/20"
                }`}
              >
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge status={s.status} />
                    <span className="rounded-md border border-[#525252]/60 bg-[#171717] px-1.5 py-0.5 text-[10px] font-medium text-[#D4D4D4]">
                      {getOwnershipLabel(s)}
                    </span>
                  </div>
                  <span className="font-mono text-[10px] text-[#A3A3A3]">
                    {s.tabs?.length || 1} tab(s)
                  </span>
                </div>
                <p className="truncate font-mono text-[11px] text-white">
                  {s.current_url || "about:blank"}
                </p>
                <p className="truncate text-[10px] text-[#A3A3A3]">
                  {s.browser_version || "Chromium"} • {s.id.slice(0, 8)}
                </p>
                {s.persistent && (
                  <p className="mt-1 flex items-center gap-1 text-[10px] text-[#A3A3A3]">
                    {s.locked ? (
                      <>
                        <Lock className="h-3 w-3 text-amber-400" />
                        <span className="text-amber-300">
                          Locked by Task {String(s.locked_by_task_id || "").slice(0, 8)}
                        </span>
                      </>
                    ) : (
                      <>
                        <Unlock className="h-3 w-3 text-emerald-400" />
                        <span className="text-emerald-300">Idle • Ready for reuse</span>
                      </>
                    )}
                  </p>
                )}
                {s.task_id && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenTask(s.task_id);
                    }}
                    className="mt-1.5 text-[10px] text-blue-400 hover:text-blue-300 hover:underline"
                  >
                    Open Task {s.task_id.slice(0, 8)}
                  </button>
                )}
              </div>
            ))}
          </GlowCard>

          <GlowCard className="p-4 lg:col-span-8 space-y-3.5">
            {activeSession && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <StatusBadge status={activeSession.status} />
                    <span className="rounded-md border border-[#525252]/60 bg-[#171717] px-2 py-0.5 text-[10px] font-medium text-[#D4D4D4]">
                      {getOwnershipLabel(activeSession)}
                    </span>
                    <span className="text-xs text-white truncate max-w-xs font-medium">
                      {activeSession.page_title || "Live Viewport"}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {activeSession.persistent && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleToggleKeepOpen(activeSession)}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1 text-xs font-medium transition disabled:opacity-50 ${
                          activeSession.keep_browser_open !== false
                            ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                            : "border-[#525252]/60 bg-[#000000]/60 text-[#A3A3A3] hover:text-white"
                        }`}
                        title="Keep persistent browser open after tasks finish"
                      >
                        <Pin className="h-3 w-3" />
                        Keep Browser Open: {activeSession.keep_browser_open !== false ? "On" : "Off"}
                      </button>
                    )}
                    {activeSession.status !== "manual_takeover" && activeSession.task_id && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleTakeover(activeSession.task_id)}
                        className="btn-warning !px-3 !py-1 text-xs disabled:opacity-50"
                      >
                        <Hand className="h-3 w-3" />
                        Take Over
                      </button>
                    )}
                    {activeSession.status === "manual_takeover" && activeSession.task_id && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleReturnControl(activeSession.task_id)}
                        className="btn-success !px-3 !py-1 text-xs disabled:opacity-50"
                      >
                        <Play className="h-3 w-3" />
                        Return Control
                      </button>
                    )}
                    {activeSession.persistent ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCloseBrowser(activeSession)}
                        className="btn-destructive !px-3 !py-1 text-xs disabled:opacity-50"
                      >
                        <Power className="h-3 w-3" />
                        {activeSession.ownership === "external_cdp"
                          ? "Disconnect CDP"
                          : "Close Browser"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleTerminate(activeSession.id)}
                        className="btn-destructive !px-3 !py-1 text-xs disabled:opacity-50"
                      >
                        <Square className="h-3 w-3" />
                        Terminate
                      </button>
                    )}
                  </div>
                </div>
                {activeSession.persistent && (activeSession.profile_dir || activeSession.cdp_url) && (
                  <p className="truncate font-mono text-[10px] text-[#A3A3A3]">
                    {activeSession.ownership === "external_cdp"
                      ? `Loopback CDP: ${activeSession.cdp_url} • Disconnecting keeps your Edge window open`
                      : `Dedicated Profile: ${activeSession.profile_dir}`}
                  </p>
                )}
                {Array.isArray(activeSession.tabs) && activeSession.tabs.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {activeSession.tabs.map((tab) => {
                      const isActiveTab = Boolean(tab.active);
                      return (
                        <button
                          key={tab.page_id || tab.index}
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            setError("");
                            try {
                              await apiFetch(
                                `/api/sessions/${encodeURIComponent(activeSession.id)}/switch-tab`,
                                {
                                  method: "POST",
                                  body: tab.page_id
                                    ? { page_id: tab.page_id }
                                    : { tab_index: tab.index },
                                }
                              );
                              await refreshScreenshot(activeSession.id);
                              await loadSessions();
                            } catch (err) {
                              setError(err.message || "Failed to switch tab.");
                            } finally {
                              setBusy(false);
                            }
                          }}
                          className={`flex max-w-[220px] items-center gap-1.5 rounded-lg border px-2 py-1 text-[10px] transition ${
                            isActiveTab
                              ? "border-[#3B82F6] bg-[#3B82F6]/15 text-white"
                              : "border-[#525252]/50 bg-[#000000]/50 text-[#A3A3A3] hover:text-white"
                          }`}
                          title={tab.url || "about:blank"}
                        >
                          <span className="font-mono">#{tab.index + 1}</span>
                          <span className="truncate">
                            {tab.title || tab.url || "New Tab"}
                          </span>
                          {tab.locked_by_task_id && (
                            <Lock
                              className="h-2.5 w-2.5 shrink-0 text-amber-400"
                              title={`Locked by task ${tab.locked_by_task_id.slice(0, 8)}`}
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => sendAction({ type: "back" })}
                    className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 p-2 text-[#A3A3A3] transition hover:text-white hover:border-[#3B82F6] disabled:opacity-50"
                    title="Back"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => sendAction({ type: "reload" })}
                    className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 p-2 text-[#A3A3A3] transition hover:text-white hover:border-[#3B82F6] disabled:opacity-50"
                    title="Reload"
                  >
                    <RotateCw className="h-4 w-4" />
                  </button>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setIsEditingUrl(false);
                      editingUrlRef.current = false;
                      if (navUrl.trim()) sendAction({ type: "goto", url: navUrl.trim() });
                    }}
                    className="flex flex-1 gap-2"
                  >
                    <input
                      type="url"
                      value={navUrl}
                      onFocus={() => {
                        setIsEditingUrl(true);
                        editingUrlRef.current = true;
                      }}
                      onBlur={() => {
                        setIsEditingUrl(false);
                        editingUrlRef.current = false;
                      }}
                      onChange={(e) => setNavUrl(e.target.value)}
                      placeholder="https://..."
                      className="min-w-0 flex-1 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 font-mono text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      className="btn-primary !px-3.5 !py-1.5 text-xs disabled:opacity-50"
                    >
                      Go
                    </button>
                  </form>
                </div>

                <div className="overflow-hidden rounded-2xl border border-[#525252]/40 bg-[#000000]">
                  {previewUrl ? (
                    <img
                      ref={imgRef}
                      src={previewUrl}
                      alt="Live Chromium viewport"
                      onClick={handleImageClick}
                      className="w-full cursor-crosshair object-contain"
                    />
                  ) : (
                    <div className="flex h-64 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-[#A3A3A3]">
                      <span>{previewError ? previewError : "Capturing live viewport..."}</span>
                      {previewError && (
                        <button
                          type="button"
                          onClick={() => void refreshScreenshot(activeSession.id)}
                          className="btn-secondary !px-3 !py-1 text-[11px]"
                        >
                          Retry Preview
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {previewUrl && previewError && (
                  <p className="text-[11px] text-amber-300/90">
                    Live preview paused temporarily: {previewError}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (typeText) {
                        sendAction({ type: "type", text: typeText });
                        setTypeText("");
                      }
                    }}
                    className="flex flex-1 gap-2"
                  >
                    <input
                      type="text"
                      value={typeText}
                      onChange={(e) => setTypeText(e.target.value)}
                      placeholder="Type into focused element..."
                      className="min-w-0 flex-1 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      className="btn-secondary !px-3 !py-1.5 text-xs disabled:opacity-50"
                    >
                      <Send className="h-3.5 w-3.5" />
                      Type
                    </button>
                  </form>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => sendAction({ type: "press", key: "Enter" })}
                    className="btn-secondary !px-3 !py-1.5 text-xs disabled:opacity-50"
                  >
                    <CornerDownLeft className="h-3.5 w-3.5" />
                    Enter
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => sendAction({ type: "scroll", deltaY: -450 })}
                    className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 p-2 text-[#A3A3A3] transition hover:text-white hover:border-[#3B82F6] disabled:opacity-50"
                    title="Scroll up"
                  >
                    <ArrowUp className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => sendAction({ type: "scroll", deltaY: 450 })}
                    className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 p-2 text-[#A3A3A3] transition hover:text-white hover:border-[#3B82F6] disabled:opacity-50"
                    title="Scroll down"
                  >
                    <ArrowDown className="h-4 w-4" />
                  </button>
                </div>
              </>
            )}
          </GlowCard>
        </div>
      )}
    </div>
  );
}
