import React, { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { ShieldAlert, Check, X, Hand } from "lucide-react";
import AuthImage from "./AuthImage.jsx";

export default function ApprovalModal({
  open,
  approval,
  step,
  submitting,
  onApprove,
  onReject,
  onTakeover,
}) {
  const [reason, setReason] = useState("");
  const [showRejectInput, setShowRejectInput] = useState(false);

  const handleRejectClick = () => {
    if (!showRejectInput) {
      setShowRejectInput(true);
      return;
    }
    onReject(reason.trim() || null);
    setReason("");
    setShowRejectInput(false);
  };

  const handleApproveClick = () => {
    setShowRejectInput(false);
    setReason("");
    onApprove();
  };

  const shotPath = approval?.screenshot_path || step?.screenshot_path || null;
  const shotBase64 = step?.screenshot_base64 || null;
  const description = approval?.description || step?.description || "";
  const rationale = approval?.rationale || step?.reason || "";
  const targetUrl = approval?.target_url || step?.url || "";
  const actionDetails = approval?.details || null;

  return (
    <AnimatePresence>
      {open && (approval || step) && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.94, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 10 }}
            transition={{ duration: 0.22, ease: "easeOut" }}
            className="pulse-amber-border w-full max-w-xl max-h-[92vh] overflow-y-auto rounded-2xl border border-[#F59E0B]/60 bg-[#262626] p-6 shadow-2xl"
          >
            <div className="mb-4 flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[#F59E0B]/60 bg-[#F59E0B]/15 text-[#FCD34D] shadow-[0_0_16px_rgba(245,158,11,0.25)]">
                <ShieldAlert className="h-6 w-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">
                  Approval Required
                </h3>
                <p className="text-xs text-[#FCD34D]/90">
                  Real browser session paused before executing a consequential action
                </p>
              </div>
            </div>

            {(shotPath || shotBase64) && (
              <div className="mb-4 overflow-hidden rounded-xl border border-[#525252]/40 bg-[#000000]/60">
                <AuthImage
                  src={shotPath}
                  base64={shotBase64}
                  alt="Paused browser state before action"
                  className="max-h-56 w-full object-contain object-top"
                />
              </div>
            )}

            <div className="mb-4 space-y-2.5 rounded-xl border border-[#525252]/40 bg-[#000000]/40 p-4 text-sm">
              <div>
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                  Proposed Action
                </span>
                <p className="mt-0.5 text-white font-medium">{description}</p>
              </div>
              {targetUrl && (
                <div>
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                    Target Page
                  </span>
                  <p className="mt-0.5 truncate font-mono text-xs text-[#3B82F6]">
                    {targetUrl}
                  </p>
                </div>
              )}
              {rationale && (
                <div>
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                    Why Approval Is Required
                  </span>
                  <p className="mt-0.5 text-xs text-[#A3A3A3]">{rationale}</p>
                </div>
              )}
              {actionDetails && (
                <details className="pt-1">
                  <summary className="cursor-pointer text-[11px] font-medium text-[#A3A3A3] hover:text-white transition">
                    Inspect exact tool call payload
                  </summary>
                  <pre className="mt-1.5 max-h-36 overflow-auto rounded-xl border border-[#525252]/40 bg-[#000000]/80 p-2.5 font-mono text-[10px] text-[#A3A3A3]">
                    {JSON.stringify(actionDetails, null, 2)}
                  </pre>
                </details>
              )}
            </div>

            {showRejectInput && (
              <div className="mb-4">
                <label className="mb-1.5 block text-xs text-[#A3A3A3]">
                  Reason for rejecting (sent back to the agent so it does not retry):
                </label>
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g., Wrong email or do not submit yet"
                  className="w-full rounded-xl border border-rose-500/50 bg-[#000000]/60 px-3 py-2 text-sm text-white placeholder-[#A3A3A3]/50 outline-none focus:border-rose-400"
                />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={submitting}
                onClick={handleApproveClick}
                className="btn-success flex-1 py-2.5 text-sm font-semibold"
              >
                <Check className="h-4 w-4" />
                Approve &amp; Continue
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={handleRejectClick}
                className="btn-destructive flex-1 py-2.5 text-sm font-semibold"
              >
                <X className="h-4 w-4" />
                {showRejectInput ? "Confirm Reject" : "Reject"}
              </button>
              {onTakeover && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={onTakeover}
                  className="btn-warning px-3.5 py-2.5 text-xs font-semibold whitespace-nowrap"
                >
                  <Hand className="h-3.5 w-3.5" />
                  Take Over
                </button>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

}
