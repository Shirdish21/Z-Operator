import React, { useMemo, useState } from "react";
import { Download, CheckCircle2, AlertCircle, FileSpreadsheet, RefreshCw } from "lucide-react";
import GlowCard from "./GlowCard.jsx";
import { apiFetch } from "../api.js";
import { saveReportWithBridgeOrFallback } from "../localBridge.js";

const PREFERRED_PREVIEW_COLS = [
  "name",
  "edition",
  "current_price",
  "currency",
  "original_price",
  "discount",
  "availability",
  "verification_status",
  "product_url",
  "source_url",
  "missing_fields_reason",
];

function isSafeHttpUrl(val) {
  if (typeof val !== "string") return false;
  return /^https?:\/\/\S+$/i.test(val.trim());
}

export default function ReportPanel({
  taskId,
  reportJson,
  reports = [],
  extractedRecords = [],
  onReportsGenerated,
}) {
  const [downloadingId, setDownloadingId] = useState(null);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const parsed = useMemo(() => {
    if (!reportJson) return null;
    try {
      return typeof reportJson === "string" ? JSON.parse(reportJson) : reportJson;
    } catch {
      return { raw: reportJson };
    }
  }, [reportJson]);

  const records = useMemo(() => {
    if (Array.isArray(parsed?.records) && parsed.records.length > 0) return parsed.records;
    if (Array.isArray(extractedRecords) && extractedRecords.length > 0) return extractedRecords;
    return [];
  }, [parsed, extractedRecords]);

  const columns = useMemo(() => {
    const present = new Set();
    for (const row of records.slice(0, 40)) {
      for (const k of Object.keys(row || {})) {
        if (!k.startsWith("_")) present.add(k);
      }
    }
    const ordered = [];
    for (const k of PREFERRED_PREVIEW_COLS) {
      if (present.has(k)) {
        ordered.push(k);
        present.delete(k);
      }
    }
    for (const rest of present) ordered.push(rest);
    return ordered.slice(0, 10);
  }, [records]);

  const researchStats = parsed?.research_summary?.stats || null;

  const handleDownload = async (report) => {
    setError("");
    setNotice("");
    setDownloadingId(report.id);
    try {
      const res = await saveReportWithBridgeOrFallback(report);
      if (res.mode === "bridge" || res.mode === "native_folder") {
        setNotice(
          res.bridge?.status === "skipped"
            ? `Skipped "${res.bridge.filename}" (duplicate exists).`
            : `Saved "${res.bridge?.filename || report.filename}" to ${res.bridge?.local_path || "Windows Downloads"}.`
        );
      }
    } catch (err) {
      setError(err.message || "Download failed.");
    } finally {
      setDownloadingId(null);
    }
  };

  const handleGenerate = async () => {
    if (!taskId) return;
    setError("");
    setGenerating(true);
    try {
      const created = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/reports/generate`, {
        method: "POST",
      });
      if (onReportsGenerated) onReportsGenerated(created);
    } catch (err) {
      setError(err.message || "Failed to generate downloadable reports.");
    } finally {
      setGenerating(false);
    }
  };

  const renderCell = (col, rawVal) => {
    const val = rawVal === null || rawVal === undefined ? "" : String(rawVal);
    if (
      (col === "product_url" || col === "direct_url" || col === "source_url" || col === "url") &&
      isSafeHttpUrl(val)
    ) {
      return (
        <a
          href={val.trim()}
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-400 underline decoration-blue-500/40 underline-offset-2 hover:text-blue-300"
        >
          {val}
        </a>
      );
    }
    if (col === "verification_status" && val) {
      const lower = val.toLowerCase();
      const cls =
        lower === "verified"
          ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
          : lower === "partial"
            ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
            : lower === "unavailable"
              ? "border-rose-500/40 bg-rose-500/15 text-rose-300"
              : "border-[#525252]/50 bg-[#525252]/20 text-[#A3A3A3]";
      return (
        <span className={`inline-block rounded-lg border px-2 py-0.5 text-[10px] font-semibold uppercase ${cls}`}>
          {val}
        </span>
      );
    }
    return val;
  };

  if (!parsed && reports.length === 0 && records.length === 0) return null;

  const verificationPassed = parsed?.verification?.passed;
  const csvReport = reports.find((r) => r.format === "csv");
  const xlsxReport = reports.find((r) => r.format === "xlsx");
  const jsonReport = reports.find((r) => r.format === "json");

  return (
    <GlowCard className="p-5" glow glowColor="rgba(59, 130, 246, 0.16)">

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FileSpreadsheet className="h-4 w-4 text-[#8B5CF6]" />
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white">
            Structured Output &amp; Reports
          </h3>
        </div>
        {parsed?.verification && (
          <span
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
              verificationPassed
                ? "border-[#10B981]/50 bg-[#10B981]/15 text-[#6EE7B7]"
                : "border-[#F59E0B]/50 bg-[#F59E0B]/15 text-[#FCD34D]"
            }`}
          >
            {verificationPassed ? (
              <CheckCircle2 className="h-3 w-3" />
            ) : (
              <AlertCircle className="h-3 w-3" />
            )}
            {verificationPassed ? "Verified" : "Partial / Unverified"}
          </span>
        )}
      </div>

      {parsed?.summary && (
        <p className="mb-4 text-sm leading-relaxed text-white">{parsed.summary}</p>
      )}

      {researchStats && (
        <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {[
            ["Discovered", researchStats.discovered],
            ["Inspected", researchStats.inspected],
            ["Verified", researchStats.verified],
            ["Unavailable", researchStats.unavailable],
            ["Skipped", researchStats.skipped],
            ["Exported", records.length],
          ].map(([label, val]) => (
            <div
              key={label}
              className="rounded-xl border border-[#525252]/40 bg-[#000000]/40 px-3 py-2"
            >
              <p className="text-[9px] uppercase tracking-wider text-[#A3A3A3]">{label}</p>
              <p className="font-mono text-sm font-semibold text-white">{val ?? 0}</p>
            </div>
          ))}
        </div>
      )}

      {Array.isArray(parsed?.verification?.evidence) && parsed.verification.evidence.length > 0 && (
        <div className="mb-4 rounded-xl border border-[#525252]/40 bg-[#000000]/40 p-3.5">
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
            Browser Verification Evidence
          </p>
          <ul className="space-y-1 text-xs text-[#A3A3A3]">
            {parsed.verification.evidence.map((line, i) => (
              <li key={i} className="font-mono text-[11px] text-white">
                • {line}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-2.5">
        {csvReport && (
          <button
            type="button"
            disabled={downloadingId === csvReport.id}
            onClick={() => handleDownload(csvReport)}
            className="btn-primary px-3.5 py-1.5 text-xs font-semibold"
          >
            <Download className="h-3.5 w-3.5" />
            Download CSV
          </button>
        )}
        {xlsxReport && (
          <button
            type="button"
            disabled={downloadingId === xlsxReport.id}
            onClick={() => handleDownload(xlsxReport)}
            className="btn-success px-3.5 py-1.5 text-xs font-semibold"
          >
            <Download className="h-3.5 w-3.5" />
            Download XLSX
          </button>
        )}
        {jsonReport && (
          <button
            type="button"
            disabled={downloadingId === jsonReport.id}
            onClick={() => handleDownload(jsonReport)}
            className="btn-important px-3.5 py-1.5 text-xs font-semibold"
          >
            <Download className="h-3.5 w-3.5" />
            Download JSON
          </button>
        )}
        {taskId && reports.length === 0 && (
          <button
            type="button"
            disabled={generating}
            onClick={handleGenerate}
            className="btn-secondary px-3.5 py-1.5 text-xs font-semibold"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${generating ? "animate-spin" : ""}`} />
            Generate Excel, CSV &amp; JSON
          </button>
        )}
      </div>

      {error && (
        <div className="mb-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="mb-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {records.length > 0 && columns.length > 0 && (
        <div className="mb-4 overflow-x-auto rounded-xl border border-[#525252]/40 bg-[#000000]/50 shadow-inner">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#525252]/40 bg-[#262626] text-[10px] uppercase tracking-wider text-[#A3A3A3]">
              <tr>
                {columns.map((c) => (
                  <th key={c} className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                    {c.replace(/_/g, " ")}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#525252]/20 text-white">
              {records.slice(0, 20).map((row, idx) => (
                <tr key={idx} className="hover:bg-[#525252]/20 transition-colors">
                  {columns.map((c) => (
                    <td key={c} className="max-w-[260px] truncate px-3.5 py-2.5">
                      {renderCell(c, row[c])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {records.length > 20 && (
            <div className="border-t border-[#525252]/40 px-3.5 py-2 text-[11px] text-[#A3A3A3]">
              Showing 20 of {records.length} extracted records. Download CSV or XLSX for full data.
            </div>
          )}
        </div>
      )}

      {parsed && (
        <details>
          <summary className="cursor-pointer text-xs font-medium text-[#A3A3A3] hover:text-white transition">
            Inspect raw JSON report &amp; timings
          </summary>
          <pre className="mt-2.5 max-h-80 overflow-auto rounded-xl border border-[#525252]/40 bg-[#000000]/80 p-3 font-mono text-[11px] leading-relaxed text-[#A3A3A3]">
            {JSON.stringify(parsed, null, 2)}
          </pre>
        </details>
      )}
    </GlowCard>
  );
}

