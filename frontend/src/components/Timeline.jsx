import React, { useEffect, useRef } from "react";
import { motion } from "framer-motion";
import StepCard from "./StepCard.jsx";
import GlowCard from "./GlowCard.jsx";

const containerVariants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { staggerChildren: 0.06 },
  },
};

export default function Timeline({ steps }) {
  const bottomRef = useRef(null);

  useEffect(() => {
    if (steps.length > 0 && bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [steps.length]);

  if (!steps || steps.length === 0) {
    return (
      <GlowCard className="flex min-h-[240px] flex-col items-center justify-center p-8 text-center">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-[#525252]/50 bg-[#000000]/40 text-white shadow-inner">
          <svg
            className="h-6 w-6 text-[#3B82F6]"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z"
            />
          </svg>
        </div>
        <p className="text-sm font-medium text-white">No steps yet. Run a task to begin.</p>
        <p className="mt-1 max-w-sm text-xs text-[#A3A3A3]">
          Every browser action, classification, and screenshot will stream here live.
        </p>
      </GlowCard>
    );
  }

  return (
    <motion.div
      variants={containerVariants}
      initial="hidden"
      animate="visible"
      className="flex flex-col gap-3"
    >
      <div className="flex items-center justify-between px-1">
        <h2 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#A3A3A3]">
          Execution Timeline
        </h2>
        <span className="text-xs font-mono text-white">
          {steps.length} {steps.length === 1 ? "step" : "steps"}
        </span>
      </div>


      <div className="flex flex-col gap-3">
        {steps.map((step) => (
          <StepCard key={`${step.step_index}-${step.timestamp}`} step={step} />
        ))}
      </div>

      <div ref={bottomRef} />
    </motion.div>
  );
}
