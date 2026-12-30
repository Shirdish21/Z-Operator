import React, { useCallback, useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  History,
  ShieldCheck,
  Cloud,
  CloudOff,
  RefreshCw,
} from "lucide-react";
import GlowCard from "../components/GlowCard.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import AuthImage from "../components/AuthImage.jsx";
import { BrowserTypeBadge } from "../components/BrowserSelector.jsx";
import { apiFetch } from "../api.js";

export default function HistoryView({ onRerunTask, cloudSyncStatus = "local_only" }) {
  const [tasks, setTasks] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [stepCursor, setStepCursor] = useState(0);
  const [error, setError] = useState("");
  const [globalShotSummary, setGlobalShotSummary] = useState(null);
  const [taskShotList, setTaskShotList] = useState([]);
  const [migrating, setMigrating] = useState(false);
  const [migrationMsg, setMigrationMsg] = useState("");
  const [migrationErr, setMigrationErr] = useState("");
  const [activeShotMeta, setActiveShotMeta] = useState(null);

  const refreshGlobalShotStatus = useCallback(() => {
    apiFetch("/api/screenshots/status")
      .then((res) => setGlobalShotSummary(res))
      .catch(() => {});
  }, []);

  useEffect(() => {
    apiFetch("/api/tasks")
      .then((list) => {
        setTasks(list || []);
        if (list && list.length > 0) setSelectedId(list[0].id);
      })
      .catch((err) => setError(err.message || "Failed to load task history."));
  }, []);

  useEffect(() => {
    refreshGlobalShotStatus();
  }, [cloudSyncStatus, refreshGlobalShotStatus]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setTaskShotList([]);
      return;
    }
    setActiveShotMeta(null);
    apiFetch(`/api/tasks/${encodeURIComponent(selectedId)}`)
      .then((d) => {
        setDetail(d);
        setStepCursor(0);
      })
      .catch((err) => setError(err.message || "Failed to load execution replay."));

    apiFetch(`/api/tasks/${encodeURIComponent(selectedId)}/screenshots`)
      .then((res) => setTaskShotList(Array.isArray(res?.screenshots) ? res.screenshots : []))
      .catch(() => setTaskShotList([]));
  }, [selectedId, cloudSyncStatus]);

  const isGlobalQuotaPaused = Boolean(
    globalShotSummary?.queue_state?.paused &&
      globalShotSummary?.queue_state?.error_category === "daily_quota_exhausted"
  );

  const handleMigrateNow = async (probe = false) => {
    if (migrating) return;
    if (isGlobalQuotaPaused && !probe) {
      setMigrationMsg("");
      setMigrationErr(
        "Cloud synchronization paused — Firestore daily quota exhausted. All screenshots are safely retained locally."
      );
      return;
    }
    setMigrating(true);
    setMigrationMsg("");
    setMigrationErr("");
    try {
      const res = await apiFetch("/api/screenshots/migrate", {
        method: "POST",
        body: { force: false, probe },
      });
      if (res?.summary) {
        setGlobalShotSummary((prev) => ({ ...(prev || {}), ...res.summary }));
      } else {
        refreshGlobalShotStatus();
      }
      if (selectedId) {
        apiFetch(`/api/tasks/${encodeURIComponent(selectedId)}/screenshots`)
          .then((r) => setTaskShotList(Array.isArray(r?.screenshots) ? r.screenshots : []))
          .catch(() => {});
        apiFetch(`/api/tasks/${encodeURIComponent(selectedId)}`)
          .then((d) => setDetail(d))
          .catch(() => {});
      }
      if (res?.blocked_by_quota || (res?.paused && res?.error_category === "daily_quota_exhausted")) {
        setMigrationErr(
          "Cloud synchronization paused — Firestore daily quota exhausted. All screenshots are safely retained locally."
        );
      } else if (res?.halted_reason || (res?.failed || 0) > 0) {
        setMigrationErr(
          res?.halted_reason || `${res.failed} screenshot(s) failed to upload to Cloud Firestore.`
        );
      } else {
        setMigrationMsg(
          res?.migrated > 0
            ? `Migrated ${res.migrated} cached screenshot(s) into Cloud Firestore.`
            : "All cached screenshots are synced to Cloud Firestore."
        );
      }
    } catch (err) {
      setMigrationErr(err?.message || "Failed to migrate screenshots to Cloud Firestore.");
    } finally {
      setMigrating(false);
    }
  };

  const steps = detail?.steps || [];
  const activeStep = steps[stepCursor] || null;

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-white">
          Task History &amp; Execution Replay
        </h2>
        <p className="text-xs text-[#A3A3A3]">
          Review persisted runs step-by-step using recorded screenshots and observations. Replay inspects past evidence; Rerun starts a fresh live Chromium session.
        </p>
      </div>

      {globalShotSummary && (globalShotSummary.total > 0 || globalShotSummary.firebase_linked) && (
        <GlowCard className="px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              {isGlobalQuotaPaused || globalShotSummary.quota_exceeded > 0 ? (
                <CloudOff className="h-4 w-4 text-amber-400" />
              ) : globalShotSummary.failed > 0 ? (
                <CloudOff className="h-4 w-4 text-rose-400" />
              ) : (
                <Cloud className="h-4 w-4 text-emerald-400" />
              )}
              <span className="font-semibold text-white">Cloud Firestore Screenshots</span>
              <span className="font-mono text-[11px] text-[#A3A3A3]">
                {globalShotSummary.synced || 0}/{globalShotSummary.total || 0} synced
              </span>
              {(globalShotSummary.uploading || 0) > 0 && (
                <span className="font-mono text-[11px] text-sky-300">
                  • {globalShotSummary.uploading} uploading
                </span>
              )}
              {(globalShotSummary.pending || 0) > 0 && (
                <span className="font-mono text-[11px] text-indigo-300">
                  • {globalShotSummary.pending} pending
                </span>
              )}
              {(globalShotSummary.local_only || 0) > 0 && (
                <span className="font-mono text-[11px] text-[#D4D4D4]">
                  • {globalShotSummary.local_only} locally saved
                </span>
              )}
              {(globalShotSummary.quota_exceeded || 0) > 0 && (
                <span className="font-mono text-[11px] text-amber-300">
                  • {globalShotSummary.quota_exceeded} quota exceeded
                </span>
              )}
              {(globalShotSummary.failed || 0) > 0 && (
                <span className="font-mono text-[11px] text-rose-300">
                  • {globalShotSummary.failed} failed
                </span>
              )}
            </div>
            {(globalShotSummary.synced < globalShotSummary.total || migrating) && (
              <div className="flex items-center gap-2">
                {isGlobalQuotaPaused ? (
                  <button
                    type="button"
                    disabled={migrating}
                    onClick={() => handleMigrateNow(true)}
                    className="btn-secondary px-3 py-1 text-[11px] font-medium disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${migrating ? "animate-spin" : ""}`} />
                    {migrating ? "Checking..." : "Check Quota"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={migrating}
                    onClick={() => handleMigrateNow(false)}
                    className="btn-secondary px-3 py-1 text-[11px] font-medium disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${migrating ? "animate-spin" : ""}`} />
                    {migrating ? "Migrating..." : "Migrate to Firestore"}
                  </button>
                )}
              </div>
            )}
          </div>
          {isGlobalQuotaPaused && (
            <p className="mt-1.5 text-[11px] text-amber-300">
              Cloud synchronization paused — Firestore daily quota exhausted. All screenshots are safely retained locally.
            </p>
          )}
          {!isGlobalQuotaPaused && migrationErr && (
            <p className="mt-1.5 text-[11px] text-rose-300">{migrationErr}</p>
          )}
          {!isGlobalQuotaPaused && !migrationErr && globalShotSummary.recent_errors?.[0]?.cloud_error && (
            <p className="mt-1.5 text-[11px] text-rose-300">
              Latest sync issue ({globalShotSummary.recent_errors[0].filename}):{" "}
              {globalShotSummary.recent_errors[0].cloud_error}
            </p>
          )}
          {migrationMsg && (
            <p className="mt-1.5 text-[11px] text-emerald-300">{migrationMsg}</p>
          )}
        </GlowCard>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-12">
        <GlowCard className="p-3 lg:col-span-4 max-h-[680px] overflow-y-auto">
          <p className="px-2 pb-2 text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
            Persisted Runs ({tasks.length})
          </p>
          {tasks.length === 0 ? (
            <div className="py-10 text-center text-xs text-[#A3A3A3]">
              No recorded runs yet.
            </div>
          ) : (
            <div className="space-y-1.5">
              {tasks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSelectedId(t.id)}
                  className={`w-full rounded-xl border p-3 text-left transition-all duration-150 ${
                    selectedId === t.id
                      ? "border-[#3B82F6]/60 bg-gradient-to-r from-[#3B82F6]/20 to-[#8B5CF6]/20 shadow-[0_0_15px_rgba(59,130,246,0.2)]"
                      : "border-[#525252]/40 bg-[#000000]/40 hover:bg-[#525252]/20"
                  }`}
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <StatusBadge status={t.status} />
                      <BrowserTypeBadge browserType={t.browser_type || "managed"} compact />
                    </div>
                    <span className="font-mono text-[10px] text-[#A3A3A3]">
                      {new Date(t.created_at).toLocaleDateString()}
                    </span>
                  </div>
                  <p className="truncate text-xs font-semibold text-white">
                    {t.short_title || t.instruction}
                  </p>
                  <p className="line-clamp-1 text-[11px] text-[#A3A3A3]">{t.instruction}</p>
                </button>
              ))}
            </div>
          )}
        </GlowCard>

        <GlowCard className="p-5 lg:col-span-8">
          {!detail ? (
            <div className="flex h-64 flex-col items-center justify-center text-xs text-[#A3A3A3]">
              <History className="mb-2 h-8 w-8 text-[#525252]" />
              Select a recorded task to step through its execution replay.
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#525252]/40 pb-3">
                <div className="min-w-0 flex-1">
                  <div className="mb-1 flex flex-wrap items-center gap-2">
                    <span className="rounded-lg border border-[#8B5CF6]/50 bg-[#8B5CF6]/15 px-2 py-0.5 text-[10px] font-semibold uppercase text-white">
                      Recorded Replay
                    </span>
                    <StatusBadge status={detail.status} />
                    <BrowserTypeBadge
                      browserType={detail.browser_type || "managed"}
                      connectionStatus={detail.browser_connection_status}
                      profileId={detail.browser_profile_id}
                    />
                    <span className="font-mono text-[10px] text-[#A3A3A3]">
                      {new Date(detail.created_at).toLocaleString()}
                    </span>
                  </div>
                  <p className="text-sm font-medium text-white">{detail.instruction}</p>
                </div>
                <button
                  type="button"
                  onClick={() => onRerunTask(detail.id)}
                  className="btn-primary px-3.5 py-1.5 text-xs font-semibold"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Rerun Live
                </button>
              </div>

              {detail.verification && (
                <div className="rounded-xl border border-[#525252]/40 bg-[#000000]/45 p-3 text-xs space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                      Goal Verification
                    </span>
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[10px]">
                      {detail.verification.goal_category && (
                        <span className="rounded-md border border-[#525252]/50 px-2 py-0.5 text-white">
                          {String(detail.verification.goal_category).replace(/_/g, " ")}
                        </span>
                      )}
                      <span
                        className={`rounded-md border px-2 py-0.5 font-semibold uppercase ${
                          detail.verification.passed
                            ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                            : "border-amber-500/40 bg-amber-500/15 text-amber-300"
                        }`}
                      >
                        {detail.verification.passed ? "Verified Complete" : detail.verification.final_decision || "Unverified"}
                      </span>
                    </div>
                  </div>
                  {detail.verification.summary && (
                    <p className="text-[#A3A3A3]">{detail.verification.summary}</p>
                  )}
                  {Array.isArray(detail.verification.incomplete_requirements) &&
                    detail.verification.incomplete_requirements.length > 0 && (
                      <p className="text-[11px] text-amber-300">
                        Unmet: {detail.verification.incomplete_requirements.join(" • ")}
                      </p>
                    )}
                </div>
              )}

              {steps.length === 0 ? (
                <p className="py-8 text-center text-xs text-[#A3A3A3]">
                  No steps were recorded for this task.
                </p>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[#525252]/40 bg-[#000000]/60 px-3.5 py-2">
                    <button
                      type="button"
                      disabled={stepCursor === 0}
                      onClick={() => setStepCursor((c) => Math.max(0, c - 1))}
                      className="btn-secondary px-3 py-1 text-xs"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      Prev
                    </button>
                    <div className="flex-1 px-2">
                      <input
                        type="range"
                        min={0}
                        max={Math.max(0, steps.length - 1)}
                        value={stepCursor}
                        onChange={(e) => setStepCursor(Number(e.target.value))}
                        className="w-full accent-[#3B82F6]"
                      />
                      <p className="text-center font-mono text-[10px] text-[#A3A3A3]">
                        Step {stepCursor + 1} of {steps.length}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={stepCursor >= steps.length - 1}
                      onClick={() => setStepCursor((c) => Math.min(steps.length - 1, c + 1))}
                      className="btn-secondary px-3 py-1 text-xs"
                    >
                      Next
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {activeStep && (
                    <div className="space-y-3 rounded-2xl border border-[#525252]/40 bg-[#000000]/40 p-4">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-mono font-semibold text-[#3B82F6]">
                          Step #{activeStep.step_index}
                        </span>
                        <span className="rounded-lg border border-[#525252]/50 bg-[#000000]/60 px-2 py-0.5 font-mono text-[10px] text-[#C4B5FD]">
                          {activeStep.tool_name || activeStep.action_type}
                        </span>
                        <StatusBadge status={activeStep.status} />
                        <span className="ml-auto font-mono text-[10px] text-[#A3A3A3]">
                          {new Date(activeStep.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                      <p className="text-sm text-white font-medium">{activeStep.description}</p>
                      {activeStep.url && (
                        <p className="font-mono text-[11px] text-[#3B82F6] break-all">
                          URL: {activeStep.url}
                        </p>
                      )}
                      {activeStep.reason && (
                        <p className="text-xs text-[#A3A3A3]">
                          <span className="font-medium text-white">Reasoning:</span> {activeStep.reason}
                        </p>
                      )}
                      {activeStep.screenshot_path ? (() => {
                        const fileMeta = taskShotList.find((s) =>
                          activeStep.screenshot_path.endsWith(`/${s.filename}`) ||
                          activeStep.screenshot_path.endsWith(`/${encodeURIComponent(s.filename)}`)
                        );
                        const cloudStatus =
                          activeShotMeta?.cloudStatus ||
                          fileMeta?.cloud_status ||
                          activeStep.screenshot_cloud_status ||
                          null;
                        const chunks =
                          activeShotMeta?.chunkCount ||
                          fileMeta?.cloud_chunk_count ||
                          activeStep.screenshot_chunk_count ||
                          null;
                        const fromFirestore = activeShotMeta?.source === "firestore";
                        return (
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-[#A3A3A3]">
                              <span>
                                {fromFirestore
                                  ? `Retrieved & SHA-256 verified from Cloud Firestore${chunks ? ` (${chunks} chunks)` : ""}`
                                  : cloudStatus === "synced"
                                    ? `Backed up in Cloud Firestore${chunks ? ` (${chunks} chunks)` : ""}`
                                    : cloudStatus === "quota_exceeded"
                                      ? "Displayed from local cache — Cloud sync paused (daily quota exhausted)"
                                      : cloudStatus === "failed"
                                        ? `Displayed from local cache — Cloud backup failed: ${fileMeta?.cloud_error || activeStep.screenshot_cloud_error || "error"}`
                                        : cloudStatus === "uploading"
                                          ? "Displayed from local cache — Uploading to Cloud Firestore"
                                          : cloudStatus === "pending"
                                            ? "Displayed from local cache — Pending Cloud Firestore sync"
                                            : cloudStatus === "local_only"
                                              ? "Locally saved (sign in with Google for Cloud Firestore)"
                                              : "Screenshot preview"}
                              </span>
                              {activeShotMeta?.sha256 && (
                                <span>SHA-256: {activeShotMeta.sha256.slice(0, 14)}…</span>
                              )}
                            </div>
                            <div className="overflow-hidden rounded-xl border border-[#525252]/40 bg-[#000000]/60">
                              <AuthImage
                                key={activeStep.screenshot_path}
                                src={activeStep.screenshot_path}
                                alt={`Replay step ${activeStep.step_index}`}
                                onStatusChange={(_st, meta) => setActiveShotMeta(meta || null)}
                                className="max-h-96 w-full object-contain"
                              />
                            </div>
                          </div>
                        );
                      })() : (
                        <div className="rounded-xl border border-dashed border-[#525252]/40 py-6 text-center text-xs text-[#A3A3A3]">
                          No screenshot captured for this step.
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {Array.isArray(detail.additional_instructions) &&
                detail.additional_instructions.length > 0 && (
                  <div className="border-t border-[#525252]/40 pt-3.5">
                    <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#93C5FD]">
                      Additional Instructions ({detail.additional_instructions.length})
                    </p>
                    <div className="space-y-1.5">
                      {detail.additional_instructions.map((item) => (
                        <div
                          key={item.id}
                          className="space-y-1 rounded-xl border border-[#525252]/40 bg-[#000000]/40 px-3.5 py-2 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-white">{item.text}</span>
                            <div className="flex items-center gap-2">
                              <span className="rounded-md border border-[#525252]/60 bg-[#171717] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[#D4D4D4]">
                                {item.status || "received"}
                              </span>
                              <span className="font-mono text-[10px] text-[#A3A3A3]">
                                {new Date(item.created_at).toLocaleString()}
                              </span>
                            </div>
                          </div>
                          {item.blocked_reason && (
                            <p className="text-[11px] text-amber-300">
                              Waiting reason: {item.blocked_reason}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

              {detail.approvals && detail.approvals.length > 0 && (
                <div className="border-t border-[#525252]/40 pt-3.5">
                  <p className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#FCD34D]">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    Approval Decisions ({detail.approvals.length})
                  </p>
                  <div className="space-y-1.5">
                    {detail.approvals.map((a) => (
                      <div
                        key={a.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#525252]/40 bg-[#000000]/40 px-3.5 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="text-white">{a.description}</p>
                          <p className="font-mono text-[10px] text-[#A3A3A3]">
                            Requested: {new Date(a.created_at).toLocaleString()}
                            {a.decided_at ? ` • Decided: ${new Date(a.decided_at).toLocaleString()}` : ""}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <StatusBadge status={a.status} />
                          {a.reason && <span className="text-[#A3A3A3]">({a.reason})</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </GlowCard>
      </div>
    </div>
  );
}
