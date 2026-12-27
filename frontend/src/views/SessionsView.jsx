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
  const [selectedId, setSelectedId] = useState(preferredSessionId || null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [previewError, setPreviewError] = useState("");
  const [navUrl, setNavUrl] = useState("");
  const [isEditingUrl, setIsEditingUrl] = useState(false);
  const [typeText, setTypeText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const imgRef = useRef(null);
  const lastBlobRef = useRef(null);
  const selectedIdRef = useRef(preferredSessionId || null);
  const editingUrlRef = useRef(false);
  const screenshotInFlightRef = useRef(false);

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
      const list = (await apiFetch("/api/sessions")) || [];
      setSessions(list);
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
    setBusy(true);
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/terminate`, {
        method: "POST",
      });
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
            Inspect active Chromium instances, tabs, and live screenshots. Click directly on the live preview to interact during manual takeover.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadSessions()}
          className="btn-secondary !px-3 !py-1.5 text-xs"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 px-4 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      {sessions.length === 0 ? (
        <GlowCard className="flex flex-col items-center justify-center py-14 text-center">
          <Monitor className="mb-2 h-8 w-8 text-[#525252]" />
          <p className="text-sm text-[#A3A3A3]">No active Chromium sessions.</p>
          <p className="mt-1 text-xs text-[#A3A3A3]/70">
            Sessions appear here live while tasks are running, paused, or in manual takeover.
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
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <StatusBadge status={s.status} />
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
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusBadge status={activeSession.status} />
                    <span className="text-xs text-white truncate max-w-xs font-medium">
                      {activeSession.page_title || "Live Viewport"}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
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
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleTerminate(activeSession.id)}
                      className="btn-destructive !px-3 !py-1 text-xs disabled:opacity-50"
                    >
                      <Square className="h-3 w-3" />
                      Terminate
                    </button>
                  </div>
                </div>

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
