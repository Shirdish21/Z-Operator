import React from "react";

/**
 * Reusable Monochrome Charcoal container with subtle elevation and optional radiant glow.
 */
export default function GlowCard({
  children,
  className = "",
  glow = false,
  glowColor = "rgba(59, 130, 246, 0.16)",
  style = {},
}) {
  return (
    <div
      className={`rounded-2xl border border-[#525252]/40 bg-[#262626] transition-all duration-300 ${className}`}
      style={{
        boxShadow: glow
          ? `0 0 24px ${glowColor}, 0 12px 32px rgba(0, 0, 0, 0.45)`
          : "0 10px 30px rgba(0, 0, 0, 0.4)",
        ...style,
      }}
    >
      {children}
    </div>
  );
}

