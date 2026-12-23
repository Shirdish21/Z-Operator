import React, { useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { resolveScreenshotUrl } from "./StepCard.jsx";

export default function ApprovalModal({ step, taskId, onDecided }) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    setReason("");
    setError(null);
  }, [step?.step_index]);

  const sendDecision = async (decision) => {
    if (!taskId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/tasks/${taskId}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision,
          reason: reason.trim() || null,
        }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Failed with status ${res.status}`);
      }
      onDecided(decision, reason.trim() || null);
    } catch (err) {
      setError(err.message || "Failed to send decision");
    } finally {
      setSubmitting(false);
    }
  };

  const mime = step?.screenshot_path && step.screenshot_path.endsWith(".jpg") ? "image/jpeg" : "image/png";
  const previewUrl = step
    ? step.screenshot_base64
      ? `data:${mime};base64,${step.screenshot_base64}`
      : resolveScreenshotUrl(step.screenshot_path)
    : null;

  return (
    <AnimatePresence>
      {step && (
        <motion.div
          key="approval-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-md"
        >
          <motion.div
            key="approval-card"
            initial={{ scale: 0.9, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.92, opacity: 0 }}
            transition={{ duration: 0.22, ease: "easeOut" }}
            className="pulse-cyan-border w-full max-w-xl rounded-2xl bg-[#0F101A]/95 p-6 text-[#E5E7EB]"
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/50 bg-rose-500/20 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-rose-300">
                  <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
                  {step.action_type || "consequential"}
                </span>
                <h2 className="mt-2 text-lg font-semibold text-white">
                  Human Approval Required
                </h2>
                <p className="text-xs text-gray-400">
                  Step #{step.step_index} is paused before executing a consequential action.
                </p>
              </div>
            </div>

            <div className="mb-4 rounded-lg border border-white/10 bg-black/40 p-3 text-sm text-gray-100">
              {step.description}
            </div>

            {previewUrl && (
              <div className="mb-4 overflow-hidden rounded-lg border border-white/10 bg-black/60">
                <img
                  src={previewUrl}
                  alt="Current browser state preview"
                  className="max-h-56 w-full object-contain"
                />
              </div>
            )}

            <div className="mb-4">
              <label
                htmlFor="approval-reason"
                className="mb-1.5 block text-xs font-medium text-gray-400"
              >
                Reason (optional)
              </label>
              <textarea
                id="approval-reason"
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Add context or instructions for the agent if rejecting..."
                className="w-full resize-none rounded-lg border border-white/10 bg-[#0A0A0F] px-3 py-2 text-sm text-[#E5E7EB] placeholder-gray-500 outline-none transition focus:border-[#00E5FF]"
              />
            </div>

            {error && (
              <div className="mb-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                {error}
              </div>
            )}

            <div className="flex items-center justify-end gap-3">
              <button
                type="button"
                disabled={submitting}
                onClick={() => sendDecision("reject")}
                className="rounded-lg bg-gradient-to-r from-rose-600 to-red-500 px-5 py-2.5 text-sm font-semibold text-white shadow-[0_0_18px_rgba(244,63,94,0.3)] transition hover:shadow-[0_0_26px_rgba(244,63,94,0.55)] disabled:opacity-50"
              >
                Reject
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => sendDecision("approve")}
                className="rounded-lg bg-gradient-to-r from-[#00E5FF] to-sky-500 px-5 py-2.5 text-sm font-semibold text-[#041016] shadow-[0_0_18px_rgba(0,229,255,0.35)] transition hover:shadow-[0_0_28px_rgba(0,229,255,0.65)] disabled:opacity-50"
              >
                Approve
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
