import React, { useMemo, useState } from "react";
import { Download, CheckCircle2, AlertCircle, FileSpreadsheet, RefreshCw, ShieldAlert, XCircle } from "lucide-react";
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
  verification = null,
  interventionHistory = [],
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
      for (const [k, v] of Object.entries(row || {})) {
        if (k.startsWith("_")) continue;
        if (k === "collected_at" || k === "missing_fields" || k === "evidence_snippet") continue;
        if (v !== null && v !== undefined && String(v).trim() !== "") {
          present.add(k);
        }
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

  const handleGenerate = async (formats) => {
    if (!taskId) return;
    setError("");
    setNotice("");
    setGenerating(true);
    try {
      const created = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/reports/generate`, {
        method: "POST",
        body: formats ? { formats } : undefined,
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

  const effectiveVerification = parsed?.verification || verification || null;
  const effectiveEvidence =
    (Array.isArray(effectiveVerification?.browser_evidence) && effectiveVerification.browser_evidence.length > 0
      ? effectiveVerification.browser_evidence
      : Array.isArray(effectiveVerification?.evidence)
        ? effectiveVerification.evidence
        : []);
  const completedRequirements = Array.isArray(effectiveVerification?.completed_requirements)
    ? effectiveVerification.completed_requirements
    : [];
  const incompleteRequirements = Array.isArray(effectiveVerification?.incomplete_requirements)
    ? effectiveVerification.incomplete_requirements
    : [];
  const historyList = Array.isArray(interventionHistory) ? interventionHistory : [];

  if (
    !parsed &&
    reports.length === 0 &&
    records.length === 0 &&
    !effectiveVerification &&
    historyList.length === 0
  ) {
    return null;
  }

  const verificationPassed = Boolean(effectiveVerification?.passed);
  const verificationDecision = effectiveVerification?.final_decision || parsed?.status || null;
  const csvReport = reports.find((r) => r.format === "csv");
  const xlsxReport = reports.find((r) => r.format === "xlsx");
  const pdfReport = reports.find((r) => r.format === "pdf");
  const docxReport = reports.find((r) => r.format === "docx");
  const jsonReport = reports.find((r) => r.format === "json");

  return (
    <GlowCard className="p-5" glow glowColor="rgba(59, 130, 246, 0.16)">

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FileSpreadsheet className="h-4 w-4 text-[#8B5CF6]" />
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white">
            Structured Output, Verification &amp; Reports
          </h3>
        </div>
        {effectiveVerification && (
          <span
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
              verificationPassed
                ? "border-[#10B981]/50 bg-[#10B981]/15 text-[#6EE7B7]"
                : verificationDecision === "blocked"
                  ? "border-[#F97316]/60 bg-[#F97316]/20 text-[#FDBA74]"
                  : verificationDecision === "failed"
                    ? "border-[#F43F5E]/50 bg-[#F43F5E]/15 text-[#FDA4AF]"
                    : "border-[#F59E0B]/50 bg-[#F59E0B]/15 text-[#FCD34D]"
            }`}
          >
            {verificationPassed ? (
              <CheckCircle2 className="h-3 w-3" />
            ) : verificationDecision === "blocked" ? (
              <ShieldAlert className="h-3 w-3" />
            ) : verificationDecision === "failed" ? (
              <XCircle className="h-3 w-3" />
            ) : (
              <AlertCircle className="h-3 w-3" />
            )}
            {verificationPassed
              ? "Verified Complete"
              : verificationDecision === "blocked"
                ? "Blocked"
                : verificationDecision === "failed"
                  ? "Verification Failed"
                  : "Partial / Unverified"}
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

      {effectiveVerification && (
        <div className="mb-4 space-y-3 rounded-xl border border-[#525252]/40 bg-[#000000]/45 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
              Goal Verification Gate
            </p>
            <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[#A3A3A3]">
              {effectiveVerification.goal_category && (
                <span className="rounded-md border border-[#525252]/50 bg-[#000000]/60 px-2 py-0.5 text-white">
                  Goal: {String(effectiveVerification.goal_category).replace(/_/g, " ")}
                </span>
              )}
              {effectiveVerification.verification_method && (
                <span className="rounded-md border border-[#525252]/50 bg-[#000000]/60 px-2 py-0.5 text-[#93C5FD]">
                  {effectiveVerification.verification_method}
                </span>
              )}
            </div>
          </div>

          {effectiveVerification.summary && !parsed?.summary && (
            <p className="text-xs leading-relaxed text-white">{effectiveVerification.summary}</p>
          )}

          {(completedRequirements.length > 0 || incompleteRequirements.length > 0) && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-2.5">
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                  Completed Requirements ({completedRequirements.length})
                </p>
                {completedRequirements.length === 0 ? (
                  <p className="text-[11px] text-[#A3A3A3]">None verified yet.</p>
                ) : (
                  <ul className="space-y-1 text-[11px] text-white">
                    {completedRequirements.map((req, i) => (
                      <li key={i} className="flex items-start gap-1.5">
                        <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400" />
                        <span>{req}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-2.5">
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                  Unmet / Remaining ({incompleteRequirements.length})
                </p>
                {incompleteRequirements.length === 0 ? (
                  <p className="text-[11px] text-[#A3A3A3]">All required outcomes met.</p>
                ) : (
                  <ul className="space-y-1 text-[11px] text-white">
                    {incompleteRequirements.map((req, i) => (
                      <li key={i} className="flex items-start gap-1.5">
                        <AlertCircle className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" />
                        <span>{req}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          {effectiveEvidence.length > 0 && (
            <div>
              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                Browser Verification Evidence
              </p>
              <ul className="space-y-1 text-xs text-[#A3A3A3]">
                {effectiveEvidence.map((line, i) => (
                  <li key={i} className="font-mono text-[11px] text-white">
                    • {line}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {historyList.length > 0 && (
        <div className="mb-4 rounded-xl border border-[#525252]/40 bg-[#000000]/40 p-3.5">
          <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#FCD34D]">
            Human Intervention Log ({historyList.length})
          </p>
          <div className="space-y-2">
            {historyList.map((ev, i) => (
              <div
                key={ev.id || i}
                className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-[#525252]/40 bg-[#000000]/50 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="font-semibold text-white">
                    {ev.title || String(ev.obstacle_kind || "obstacle").replace(/_/g, " ")}
                  </p>
                  {ev.unfinished_action && (
                    <p className="text-[11px] text-[#A3A3A3]">Step: {ev.unfinished_action}</p>
                  )}
                  {ev.decision_note && (
                    <p className="text-[11px] text-[#93C5FD]">Note: {ev.decision_note}</p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                  <span className="rounded-md border border-[#525252]/50 bg-[#000000]/60 px-2 py-0.5 text-white">
                    {ev.decision ? String(ev.decision).replace(/_/g, " ") : "awaiting user"}
                  </span>
                  <span
                    className={`rounded-md border px-2 py-0.5 ${
                      ev.resolved
                        ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                        : "border-amber-500/40 bg-amber-500/15 text-amber-300"
                    }`}
                  >
                    {ev.resolved ? "resolved" : "pending"}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-2.5">
        {xlsxReport && (
          <button
            type="button"
            disabled={downloadingId === xlsxReport.id}
            onClick={() => handleDownload(xlsxReport)}
            className="btn-success px-3.5 py-1.5 text-xs font-semibold"
          >
            <Download className="h-3.5 w-3.5" />
            Download Excel (.xlsx)
          </button>
        )}
        {pdfReport && (
          <button
            type="button"
            disabled={downloadingId === pdfReport.id}
            onClick={() => handleDownload(pdfReport)}
            className="btn-important px-3.5 py-1.5 text-xs font-semibold"
          >
            <Download className="h-3.5 w-3.5" />
            Download PDF (.pdf)
          </button>
        )}
        {docxReport && (
          <button
            type="button"
            disabled={downloadingId === docxReport.id}
            onClick={() => handleDownload(docxReport)}
            className="btn-primary px-3.5 py-1.5 text-xs font-semibold"
          >
            <Download className="h-3.5 w-3.5" />
            Download Word (.docx)
          </button>
        )}
        {csvReport && (
          <button
            type="button"
            disabled={downloadingId === csvReport.id}
            onClick={() => handleDownload(csvReport)}
            className="btn-secondary px-3.5 py-1.5 text-xs font-semibold"
          >
            <Download className="h-3.5 w-3.5" />
            Download CSV
          </button>
        )}
        {jsonReport && (
          <button
            type="button"
            disabled={downloadingId === jsonReport.id}
            onClick={() => handleDownload(jsonReport)}
            className="btn-secondary px-3.5 py-1.5 text-xs font-semibold"
          >
            <Download className="h-3.5 w-3.5" />
            Download JSON
          </button>
        )}
        {taskId && !xlsxReport && (
          <button
            type="button"
            disabled={generating}
            onClick={() => handleGenerate(["xlsx"])}
            className="btn-secondary px-3 py-1.5 text-xs font-semibold"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${generating ? "animate-spin" : ""}`} />
            Export Excel
          </button>
        )}
        {taskId && !pdfReport && (
          <button
            type="button"
            disabled={generating}
            onClick={() => handleGenerate(["pdf"])}
            className="btn-secondary px-3 py-1.5 text-xs font-semibold"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${generating ? "animate-spin" : ""}`} />
            Export PDF
          </button>
        )}
        {taskId && !docxReport && (
          <button
            type="button"
            disabled={generating}
            onClick={() => handleGenerate(["docx"])}
            className="btn-secondary px-3 py-1.5 text-xs font-semibold"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${generating ? "animate-spin" : ""}`} />
            Export Word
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
              Showing 20 of {records.length} extracted records. Download Excel, PDF, Word, or CSV for full data.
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

