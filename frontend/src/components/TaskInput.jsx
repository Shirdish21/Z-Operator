import React, { useState } from "react";
import { motion } from "framer-motion";
import GlowCard from "./GlowCard.jsx";

const DEMO_PROMPT =
  "Open http://localhost:8000/demo/crm.html, fill the form with Name=Test User, Email=test@example.com, Enquiry=Need pricing info, submit it, then extract all records from the table and generate a JSON report.";

export default function TaskInput({ onExecute, isBusy }) {
  const [instruction, setInstruction] = useState("");
  const [focused, setFocused] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const trimmed = instruction.trim();
    if (!trimmed || isBusy) return;
    await onExecute(trimmed);
  };

  const handleLoadDemo = () => {
    setInstruction(DEMO_PROMPT);
  };

  return (
    <GlowCard glow={focused} className="p-4">
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="task-instruction"
            className="text-xs font-semibold uppercase tracking-[0.14em] text-cyan-300/90"
          >
            Mission Directive
          </label>
          <button
            type="button"
            onClick={handleLoadDemo}
            className="rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-gray-300 transition hover:border-cyan-400/40 hover:text-cyan-300"
          >
            Load CRM Demo Prompt
          </button>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-stretch">
          <textarea
            id="task-instruction"
            rows={2}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                handleSubmit(e);
              }
            }}
            placeholder="Describe the task..."
            className="flex-1 resize-none rounded-lg border border-white/10 bg-[#0A0A0F]/80 px-4 py-3 text-sm text-[#E5E7EB] placeholder-gray-500 outline-none transition focus:border-[#00E5FF] focus:shadow-[0_0_24px_rgba(0,229,255,0.25)]"
          />

          <motion.button
            type="submit"
            disabled={!instruction.trim() || isBusy}
            whileHover={{ scale: instruction.trim() && !isBusy ? 1.02 : 1 }}
            whileTap={{ scale: instruction.trim() && !isBusy ? 0.98 : 1 }}
            className="inline-flex min-w-[132px] items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-[#A855F7] via-[#8B5CF6] to-[#6366F1] px-6 py-3 text-sm font-semibold text-white shadow-[0_0_18px_rgba(168,85,247,0.35)] transition hover:shadow-[0_0_28px_rgba(168,85,247,0.6)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isBusy ? (
              <>
                <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                <span>Running</span>
              </>
            ) : (
              <>
                <span>Execute</span>
                <span aria-hidden="true">→</span>
              </>
            )}
          </motion.button>
        </div>

        <div className="flex items-center justify-between text-[11px] text-gray-500">
          <span>Tip: Press Ctrl+Enter to execute immediately.</span>
          <a
            href="http://localhost:8000/demo/crm.html"
            target="_blank"
            rel="noreferrer"
            className="text-cyan-400/80 transition hover:text-cyan-300"
          >
            Open Demo CRM ↗
          </a>
        </div>
      </form>
    </GlowCard>
  );
}
