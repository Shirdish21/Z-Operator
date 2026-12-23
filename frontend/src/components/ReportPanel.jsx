import React, { useMemo } from "react";
import { motion } from "framer-motion";
import GlowCard from "./GlowCard.jsx";

export default function ReportPanel({ reportJson }) {
  const parsed = useMemo(() => {
    if (!reportJson) return null;
    if (typeof reportJson === "object") return reportJson;
    try {
      return JSON.parse(reportJson);
    } catch {
      return reportJson;
    }
  }, [reportJson]);

  if (parsed === null || parsed === undefined) return null;

  // Determine whether we have an array of objects to render as a table
  const tableRows = useMemo(() => {
    if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "object") {
      return parsed;
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray(parsed.records) &&
      parsed.records.length > 0 &&
      typeof parsed.records[0] === "object"
    ) {
      return parsed.records;
    }
    return null;
  }, [parsed]);

  const columns = useMemo(() => {
    if (!tableRows) return [];
    const keys = new Set();
    tableRows.forEach((row) => Object.keys(row || {}).forEach((k) => keys.add(k)));
    return Array.from(keys);
  }, [tableRows]);

  const handleDownload = () => {
    const content =
      typeof parsed === "string" ? parsed : JSON.stringify(parsed, null, 2);
    const blob = new Blob([content], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "report.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.32, ease: "easeOut" }}
    >
      <GlowCard glow glowColor="rgba(0, 229, 255, 0.2)" className="p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white">Structured Report</h2>
              {parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.status && (
                <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                  parsed.status === "completed"
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                    : parsed.status === "partial"
                      ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                      : "border-rose-500/40 bg-rose-500/15 text-rose-300"
                }`}>
                  {parsed.status}
                </span>
              )}
              {parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.model && (
                <span className="font-mono text-[10px] text-gray-500">{parsed.model}</span>
              )}
            </div>
            {parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.summary && (
              <p className="mt-0.5 text-xs text-gray-400">{parsed.summary}</p>
            )}
          </div>
          <button
            type="button"
            onClick={handleDownload}
            className="rounded-lg border border-cyan-400/40 bg-cyan-400/10 px-3.5 py-1.5 text-xs font-semibold text-cyan-300 transition hover:bg-cyan-400/20 hover:shadow-[0_0_16px_rgba(0,229,255,0.3)]"
          >
            Download JSON
          </button>
        </div>

        {parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.verification?.checks && (
          <div className="mb-4 flex flex-wrap gap-2">
            {Object.entries(parsed.verification.checks).map(([key, ok]) => (
              <span
                key={key}
                className={`rounded-md border px-2 py-1 text-[11px] font-mono ${
                  ok
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-rose-500/30 bg-rose-500/10 text-rose-300"
                }`}
              >
                {ok ? "✓" : "✗"} {key}
              </span>
            ))}
          </div>
        )}

        {parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.timings && (
          <div className="mb-4 grid grid-cols-2 gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-[11px] font-mono text-gray-300 sm:grid-cols-4">
            <div><span className="text-gray-500">Exec: </span>{((parsed.timings.execution_ms || 0) / 1000).toFixed(1)}s</div>
            <div><span className="text-gray-500">Approval: </span>{((parsed.timings.approval_wait_ms || 0) / 1000).toFixed(1)}s</div>
            <div><span className="text-gray-500">Browser: </span>{((parsed.timings.browser_start_ms || 0) / 1000).toFixed(1)}s</div>
            <div><span className="text-gray-500">API Calls: </span>{parsed.timings.model_calls ?? 0}</div>
          </div>
        )}

        {tableRows ? (
          <div className="overflow-x-auto rounded-lg border border-white/10">
            <table className="w-full text-left text-xs">
              <thead className="bg-white/[0.04] text-[11px] uppercase tracking-wider text-gray-400">
                <tr>
                  {columns.map((col) => (
                    <th key={col} className="px-3 py-2.5 font-semibold">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {tableRows.map((row, idx) => (
                  <tr key={idx} className="hover:bg-white/[0.03]">
                    {columns.map((col) => (
                      <td key={col} className="px-3 py-2.5 text-gray-200 align-top">
                        {typeof row[col] === "object" && row[col] !== null
                          ? JSON.stringify(row[col])
                          : String(row[col] ?? "")}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <pre className="max-h-96 overflow-auto rounded-lg border border-white/10 bg-[#0A0A0F]/90 p-4 font-mono text-xs leading-relaxed text-cyan-100">
            {typeof parsed === "string" ? parsed : JSON.stringify(parsed, null, 2)}
          </pre>
        )}
      </GlowCard>
    </motion.div>
  );
}
