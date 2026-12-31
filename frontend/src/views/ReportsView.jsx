import React, { useEffect, useState } from "react";
import { Download, FileSpreadsheet, RefreshCw } from "lucide-react";
import GlowCard from "../components/GlowCard.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import { apiFetch } from "../api.js";
import { saveReportWithBridgeOrFallback } from "../localBridge.js";

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function ReportsView({ onOpenTask }) {
  const [reports, setReports] = useState([]);
  const [formatFilter, setFormatFilter] = useState("all");
  const [downloadingId, setDownloadingId] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = async () => {
    setError("");
    try {
      const data = await apiFetch("/api/reports");
      setReports(data || []);
    } catch (err) {
      setError(err.message || "Failed to load reports.");
    }
  };

  useEffect(() => {
    load();
  }, []);

  const filtered =
    formatFilter === "all"
      ? reports
      : reports.filter((r) => r.format === formatFilter);

  const handleDownload = async (report) => {
    setDownloadingId(report.id);
    setError("");
    setNotice("");
    try {
      const res = await saveReportWithBridgeOrFallback(report);
      if (res.mode === "bridge" || res.mode === "native_folder") {
        setNotice(
          res.bridge?.status === "skipped"
            ? `Skipped "${res.bridge.filename}" (duplicate exists).`
            : `Saved "${res.bridge?.filename || report.filename}" to ${res.bridge?.local_path || "Windows Downloads"}.`
        );
      }
      await load();
    } catch (err) {
      setError(err.message || "Download failed.");
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-white">Reports</h2>
          <p className="text-xs text-[#A3A3A3]">
            Download genuine Excel (.xlsx), PDF (.pdf), Word (.docx), CSV, and JSON exports generated from real extracted browser data.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={formatFilter}
            onChange={(e) => setFormatFilter(e.target.value)}
            className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 text-xs text-white outline-none focus:border-[#3B82F6]"
          >
            <option value="all" className="bg-[#262626] text-white">All Formats</option>
            <option value="xlsx" className="bg-[#262626] text-white">Excel (.xlsx)</option>
            <option value="pdf" className="bg-[#262626] text-white">PDF (.pdf)</option>
            <option value="docx" className="bg-[#262626] text-white">Word (.docx)</option>
            <option value="csv" className="bg-[#262626] text-white">CSV</option>
            <option value="json" className="bg-[#262626] text-white">JSON</option>
          </select>
          <button
            type="button"
            onClick={load}
            className="btn-secondary !px-3 !py-1.5 text-xs"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 px-4 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 px-4 py-2 text-xs text-emerald-300">
          {notice}
        </div>
      )}

      <GlowCard className="overflow-hidden">
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 text-center">
            <FileSpreadsheet className="mb-2 h-8 w-8 text-[#525252]" />
            <p className="text-sm text-[#A3A3A3]">No reports generated yet.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#525252]/40 bg-[#000000]/40 text-[10px] uppercase tracking-wider text-[#A3A3A3]">
                <tr>
                  <th className="px-4 py-3">File</th>
                  <th className="px-4 py-3">Format</th>
                  <th className="px-4 py-3">Source Task</th>
                  <th className="px-4 py-3">Rows</th>
                  <th className="px-4 py-3">Size</th>
                  <th className="px-4 py-3">Downloads</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#525252]/30">
                {filtered.map((r) => (
                  <tr key={r.id} className="transition-colors hover:bg-[#525252]/10">
                    <td className="px-4 py-3 font-mono text-[11px] text-white">
                      {r.filename}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded-lg border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                          r.format === "pdf"
                            ? "border-rose-500/40 bg-rose-500/15 text-rose-300"
                            : r.format === "docx"
                              ? "border-blue-500/40 bg-blue-500/15 text-blue-300"
                              : r.format === "xlsx"
                                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                                : "border-[#525252]/40 bg-[#000000]/60 text-violet-300"
                        }`}
                      >
                        {r.format}
                      </span>
                    </td>
                    <td className="max-w-[240px] px-4 py-3">
                      <button
                        type="button"
                        onClick={() => onOpenTask(r.task_id)}
                        className="block truncate text-left text-[#A3A3A3] transition-colors hover:text-white"
                      >
                        {r.task_instruction}
                      </button>
                      <div className="mt-0.5 flex items-center gap-2">
                        <StatusBadge status={r.task_status} />
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-white">{r.record_count}</td>
                    <td className="px-4 py-3 font-mono text-[#A3A3A3]">{formatBytes(r.size_bytes)}</td>
                    <td className="px-4 py-3 font-mono text-[#A3A3A3]">{r.download_count}</td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        disabled={downloadingId === r.id}
                        onClick={() => handleDownload(r)}
                        className="btn-success !px-3 !py-1.5 text-xs disabled:opacity-50"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Download
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlowCard>
    </div>
  );
}
