import React from "react";

/**
 * Reusable Aceternity-style glassmorphic container with optional cyan glow.
 */
export default function GlowCard({
  children,
  className = "",
  glow = false,
  glowColor = "rgba(0, 229, 255, 0.25)",
  style = {},
}) {
  return (
    <div
      className={`rounded-xl border border-white/[0.08] bg-white/[0.04] backdrop-blur-md transition-shadow duration-300 ${className}`}
      style={{
        boxShadow: glow ? `0 0 24px ${glowColor}` : "0 8px 30px rgba(0, 0, 0, 0.35)",
        ...style,
      }}
    >
      {children}
    </div>
  );
}
