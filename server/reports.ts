import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import {
  computeRecordMergeKey,
  mergeTwoRecords,
  normalizeCurrencyCode,
  parsePriceParts,
  unwrapAndNormalizeUrl,
} from "./researchUtils.ts";
import * as store from "./store.ts";
import type { ReportFileRecord, TaskRecord } from "./types.ts";

function sanitizeSpreadsheetCell(value: unknown): string {
  const str =
    value === null || value === undefined
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  // Neutralize spreadsheet formula injection when opened in Excel/Sheets
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function escapeCsvCell(value: unknown): string {
  const safe = sanitizeSpreadsheetCell(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function isSafeHttpUrl(val: unknown): string | null {
  const s = String(val ?? "").trim();
  if (!/^https?:\/\/\S+$/i.test(s)) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return unwrapAndNormalizeUrl(parsed.toString());
    }
  } catch {
    return null;
  }
  return null;
}

const PREFERRED_COLUMN_ORDER: string[] = [
  "name",
  "edition",
  "platform",
  "current_price",
  "currency",
  "original_price",
  "discount",
  "availability",
  "rating",
  "review_count",
  "description",
  "specifications",
  "product_url",
  "source_url",
  "verification_status",
  "missing_fields_reason",
  "missing_fields",
  "evidence_snippet",
  "collected_at",
];

const HEADER_LABELS: Record<string, string> = {
  name: "Product / Record Name",
  edition: "Edition / Variant",
  platform: "Platform",
  current_price: "Current Price",
  currency: "Currency",
  original_price: "Original Price",
  discount: "Discount",
  availability: "Availability",
  rating: "Rating",
  review_count: "Reviews",
  description: "Description",
  specifications: "Specifications",
  product_url: "Direct Product URL",
  direct_url: "Direct Product URL",
  source_url: "Source URL",
  url: "URL",
  verification_status: "Verification Status",
  missing_fields_reason: "Missing / Unverified Notes",
  missing_fields: "Missing Fields",
  evidence_snippet: "Evidence",
  collected_at: "Collected At (UTC)",
};

function formatHeaderLabel(key: string): string {
  if (HEADER_LABELS[key]) return HEADER_LABELS[key];
  return key
    .replace(/^_+/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function collectColumns(records: Array<Record<string, unknown>>): string[] {
  const present = new Set<string>();
  for (const row of records) {
    for (const key of Object.keys(row || {})) {
      if (!key.startsWith("_")) present.add(key);
    }
  }
  const ordered: string[] = [];
  for (const k of PREFERRED_COLUMN_ORDER) {
    if (present.has(k)) {
      ordered.push(k);
      present.delete(k);
    }
  }
  for (const rest of present) {
    ordered.push(rest);
  }
  return ordered;
}

export function deduplicateRecords(
  records: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const mergedMap = new Map<string, Record<string, unknown>>();
  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const key = computeRecordMergeKey(rec);
    const existing = mergedMap.get(key);
    if (!existing) {
      mergedMap.set(key, { ...rec });
    } else {
      mergedMap.set(key, mergeTwoRecords(existing, rec));
    }
  }
  return Array.from(mergedMap.values());
}

function normalizeRecordForExport(
  row: Record<string, unknown>,
  task: TaskRecord,
  fallbackTimestamp: string
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  if (out.currency) {
    out.currency = normalizeCurrencyCode(out.currency);
  }
  // Separate numeric price & currency when current_price still contains currency symbol
  if (out.current_price !== undefined && out.current_price !== "") {
    const parsed = parsePriceParts(out.current_price, out.currency ? String(out.currency) : null);
    if (parsed.numeric !== null) {
      out.current_price = parsed.numeric;
      if (!out.currency && parsed.currency) out.currency = parsed.currency;
    }
  } else if (out.price !== undefined && out.price !== "") {
    const parsed = parsePriceParts(out.price, out.currency ? String(out.currency) : null);
    if (parsed.numeric !== null) {
      out.current_price = parsed.numeric;
      if (!out.currency && parsed.currency) out.currency = parsed.currency;
    }
  }
  if (out.original_price !== undefined && out.original_price !== "") {
    const parsedOrig = parsePriceParts(out.original_price, out.currency ? String(out.currency) : null);
    if (parsedOrig.numeric !== null) {
      out.original_price = parsedOrig.numeric;
    }
  }
  if (out.product_url) {
    out.product_url = unwrapAndNormalizeUrl(String(out.product_url));
  }
  if (!out.source_url) {
    out.source_url = row._source_url || task.target_url || task.current_url || "";
  } else {
    out.source_url = unwrapAndNormalizeUrl(String(out.source_url));
  }
  if (!out.collected_at) {
    out.collected_at = fallbackTimestamp;
  }
  if (Array.isArray(out.missing_fields)) {
    out.missing_fields = out.missing_fields.join(", ");
  }
  if (out.missing_fields && !out.missing_fields_reason) {
    out.missing_fields_reason = `Missing: ${String(out.missing_fields)}`;
  }
  return out;
}

const URL_COLUMN_KEYS = new Set(["product_url", "direct_url", "source_url", "url"]);

export function generateCsvContent(
  task: TaskRecord,
  records: Array<Record<string, unknown>>
): string {
  const generatedAt = new Date().toISOString();
  const normalized = records.map((r) => normalizeRecordForExport(r, task, generatedAt));
  const columns = collectColumns(normalized);

  if (columns.length === 0) {
    return [
      "Task ID,Generated At,Source URL,Verification Status,Note",
      [
        escapeCsvCell(task.id),
        escapeCsvCell(generatedAt),
        escapeCsvCell(task.target_url || task.current_url || ""),
        escapeCsvCell(task.verification?.passed ? "verified" : "unverified"),
        escapeCsvCell(task.verification?.summary || "No records extracted."),
      ].join(","),
    ].join("\r\n");
  }

  if (!columns.includes("source_url")) columns.push("source_url");
  if (!columns.includes("collected_at")) columns.push("collected_at");

  const headerLine = columns.map((c) => escapeCsvCell(formatHeaderLabel(c))).join(",");
  const lines = [headerLine];
  for (const row of normalized) {
    lines.push(columns.map((col) => escapeCsvCell(row[col] ?? "")).join(","));
  }
  return lines.join("\r\n");
}

function getStatusFillColor(status: string): string | null {
  const lower = status.toLowerCase();
  if (lower === "verified") return "FFD1FAE5"; // soft emerald
  if (lower === "partial") return "FFFEF3C7"; // soft amber
  if (lower === "unavailable") return "FFFFE4E6"; // soft rose
  if (lower === "unverified") return "FFE2E8F0"; // soft slate
  if (lower === "skipped") return "FFF1F5F9";
  if (lower === "inspected" || lower === "discovered") return "FFE0F2FE";
  return null;
}

export async function generateXlsxBuffer(
  task: TaskRecord,
  records: Array<Record<string, unknown>>
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Z-Operator";
  workbook.created = new Date();

  const generatedAt = new Date().toISOString();
  const normalized = records.map((r) => normalizeRecordForExport(r, task, generatedAt));

  // Sheet 1: Research Data
  const dataSheet = workbook.addWorksheet("Research Data");
  const columns = collectColumns(normalized);

  if (columns.length === 0) {
    dataSheet.columns = [
      { header: "Task ID", key: "task_id", width: 38 },
      { header: "Generated At (UTC)", key: "generated_at", width: 26 },
      { header: "Source URL", key: "source_url", width: 44 },
      { header: "Verification Status", key: "verification_status", width: 20 },
      { header: "Notes", key: "message", width: 56 },
    ];
    const row = dataSheet.addRow({
      task_id: task.id,
      generated_at: generatedAt,
      source_url: task.target_url || task.current_url || "",
      verification_status: task.verification?.passed ? "verified" : "unverified",
      message: task.verification?.summary || "No records extracted.",
    });
    const safeSrc = isSafeHttpUrl(task.target_url || task.current_url || "");
    if (safeSrc) {
      const cell = row.getCell("source_url");
      cell.value = { text: safeSrc, hyperlink: safeSrc };
      cell.font = { color: { argb: "FF1D4ED8" }, underline: true };
    }
  } else {
    dataSheet.columns = columns.map((col) => ({
      header: formatHeaderLabel(col),
      key: col,
      width: Math.min(Math.max(formatHeaderLabel(col).length + 6, 16), 54),
    }));

    for (const rowObj of normalized) {
      const values: Record<string, unknown> = {};
      for (const col of columns) {
        const raw = rowObj[col];
        if (typeof raw === "number" && (col === "current_price" || col === "original_price")) {
          values[col] = raw;
        } else {
          values[col] = sanitizeSpreadsheetCell(raw ?? "");
        }
      }
      const addedRow = dataSheet.addRow(values);

      // Apply clickable hyperlinks for URL columns
      for (const col of columns) {
        if (URL_COLUMN_KEYS.has(col)) {
          const safeUrl = isSafeHttpUrl(rowObj[col]);
          if (safeUrl) {
            const cell = addedRow.getCell(col);
            cell.value = { text: safeUrl, hyperlink: safeUrl };
            cell.font = { color: { argb: "FF1D4ED8" }, underline: true };
          }
        }
      }

      // Apply numeric formatting on price columns
      for (const priceCol of ["current_price", "original_price"]) {
        if (columns.includes(priceCol) && typeof rowObj[priceCol] === "number") {
          const cell = addedRow.getCell(priceCol);
          cell.numFmt = "#,##0.00";
        }
      }

      // Color-code verification status
      if (columns.includes("verification_status")) {
        const statusVal = String(rowObj.verification_status ?? "");
        const fillArgb = getStatusFillColor(statusVal);
        if (fillArgb) {
          const cell = addedRow.getCell("verification_status");
          cell.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: { argb: fillArgb },
          };
          cell.font = { bold: true };
        }
      }
    }

    // Auto-adjust column widths cleanly
    dataSheet.columns.forEach((col, colIdx) => {
      const key = columns[colIdx];
      let maxLen = formatHeaderLabel(key).length;
      col.eachCell?.({ includeEmpty: false }, (cell) => {
        const rawVal = cell.value;
        const text =
          rawVal && typeof rawVal === "object" && "text" in rawVal
            ? String((rawVal as { text: unknown }).text ?? "")
            : String(rawVal ?? "");
        if (text.length > maxLen) maxLen = text.length;
      });
      col.width = Math.min(Math.max(maxLen + 4, 14), URL_COLUMN_KEYS.has(key) ? 58 : 48);
    });

    // Enable autofilter across the header row
    dataSheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: columns.length },
    };
  }

  const headerRow = dataSheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF0F172A" },
  };
  headerRow.alignment = { vertical: "middle", horizontal: "left" };
  headerRow.height = 24;
  dataSheet.views = [{ state: "frozen", ySplit: 1 }];

  // Sheet 2: Report Summary & Provenance
  const summarySheet = workbook.addWorksheet("Summary");
  summarySheet.columns = [
    { header: "Metric / Field", key: "field", width: 32 },
    { header: "Value", key: "value", width: 78 },
  ];
  const sHeader = summarySheet.getRow(1);
  sHeader.font = { bold: true, color: { argb: "FFFFFFFF" } };
  sHeader.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF1E1B4B" },
  };
  sHeader.height = 22;

  const stats = task.research_stats;
  const verifiedCount = normalized.filter((r) => r.verification_status === "verified").length;
  const partialCount = normalized.filter((r) => r.verification_status === "partial").length;
  const unverifiedCount = normalized.filter((r) => r.verification_status === "unverified").length;
  const unavailableCount = normalized.filter((r) => r.verification_status === "unavailable").length;

  summarySheet.addRows([
    { field: "Task ID", value: sanitizeSpreadsheetCell(task.id) },
    { field: "Instruction", value: sanitizeSpreadsheetCell(task.instruction) },
    { field: "Research Mode", value: sanitizeSpreadsheetCell(task.research_mode || "general") },
    {
      field: "Requested Fields",
      value: sanitizeSpreadsheetCell((task.requested_fields || []).join(", ") || "dynamic"),
    },
    {
      field: "Target / Primary Source URL",
      value: sanitizeSpreadsheetCell(task.target_url || task.current_url || ""),
    },
    { field: "Task Status", value: sanitizeSpreadsheetCell(task.status) },
    { field: "Generated At (UTC)", value: generatedAt },
    { field: "Model", value: sanitizeSpreadsheetCell(task.model_name || "") },
    { field: "Total Records Discovered", value: stats?.discovered ?? normalized.length },
    { field: "Total Records Inspected", value: stats?.inspected ?? normalized.length },
    { field: "Total Records Verified", value: stats?.verified ?? verifiedCount },
    { field: "Records Partial (Missing Some Fields)", value: partialCount },
    { field: "Records Unverified", value: unverifiedCount },
    { field: "Total Records Unavailable", value: stats?.unavailable ?? unavailableCount },
    { field: "Total Records Skipped", value: stats?.skipped ?? 0 },
    { field: "Total Unique Records Exported", value: normalized.length },
    { field: "Pages Visited", value: stats?.pages_visited ?? 0 },
    {
      field: "Overall Verification Passed",
      value: String(Boolean(task.verification?.passed)),
    },
    {
      field: "Verification Summary",
      value: sanitizeSpreadsheetCell(task.verification?.summary || ""),
    },
    {
      field: "Verification Evidence",
      value: sanitizeSpreadsheetCell((task.verification?.evidence || []).join(" | ")),
    },
  ]);

  // Sheet 3: Research Queue (discovered / inspected / verified / unavailable / skipped)
  const candidates = task.research_candidates || [];
  if (candidates.length > 0) {
    const queueSheet = workbook.addWorksheet("Research Queue");
    queueSheet.columns = [
      { header: "Item Name", key: "name", width: 42 },
      { header: "Status", key: "status", width: 16 },
      { header: "URL", key: "url", width: 58 },
      { header: "Note", key: "note", width: 48 },
      { header: "Discovered At (UTC)", key: "discovered_at", width: 24 },
      { header: "Updated At (UTC)", key: "updated_at", width: 24 },
    ];
    const qHeader = queueSheet.getRow(1);
    qHeader.font = { bold: true, color: { argb: "FFFFFFFF" } };
    qHeader.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF0F172A" },
    };
    qHeader.height = 22;
    queueSheet.views = [{ state: "frozen", ySplit: 1 }];

    for (const c of candidates) {
      const r = queueSheet.addRow({
        name: sanitizeSpreadsheetCell(c.name),
        status: c.status,
        url: sanitizeSpreadsheetCell(c.url),
        note: sanitizeSpreadsheetCell(c.note || ""),
        discovered_at: c.discovered_at,
        updated_at: c.updated_at,
      });
      const safeUrl = isSafeHttpUrl(c.url);
      if (safeUrl) {
        const urlCell = r.getCell("url");
        urlCell.value = { text: safeUrl, hyperlink: safeUrl };
        urlCell.font = { color: { argb: "FF1D4ED8" }, underline: true };
      }
      const fillArgb = getStatusFillColor(c.status);
      if (fillArgb) {
        const stCell = r.getCell("status");
        stCell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: fillArgb },
        };
        stCell.font = { bold: true };
      }
    }
  }

  const raw = await workbook.xlsx.writeBuffer();
  return Buffer.from(raw);
}

export async function generateAndStoreReports(
  task: TaskRecord,
  records: Array<Record<string, unknown>>
): Promise<ReportFileRecord[]> {
  fs.mkdirSync(store.REPORTS_DIR, { recursive: true });
  const deduped = deduplicateRecords(records);
  const created: ReportFileRecord[] = [];
  const shortId = task.id.slice(0, 8);
  const ts = Date.now();
  const sourceUrl = task.target_url || task.current_url || null;

  // CSV
  const csvId = crypto.randomUUID();
  const csvFilename = `zop-${shortId}-${ts}.csv`;
  const csvContent = generateCsvContent(task, deduped);
  const csvBuf = Buffer.from(csvContent, "utf-8");
  fs.writeFileSync(path.join(store.REPORTS_DIR, csvFilename), csvBuf);
  created.push(
    store.saveReportRecord({
      id: csvId,
      task_id: task.id,
      owner_id: task.owner_id,
      format: "csv",
      filename: csvFilename,
      source_url: sourceUrl,
      record_count: deduped.length,
      size_bytes: csvBuf.length,
      created_at: store.utcNowIso(),
      download_count: 0,
      last_downloaded_at: null,
      report_data_json: JSON.stringify(deduped),
    })
  );

  // XLSX
  const xlsxId = crypto.randomUUID();
  const xlsxFilename = `zop-${shortId}-${ts}.xlsx`;
  const xlsxBuf = await generateXlsxBuffer(task, deduped);
  fs.writeFileSync(path.join(store.REPORTS_DIR, xlsxFilename), xlsxBuf);
  created.push(
    store.saveReportRecord({
      id: xlsxId,
      task_id: task.id,
      owner_id: task.owner_id,
      format: "xlsx",
      filename: xlsxFilename,
      source_url: sourceUrl,
      record_count: deduped.length,
      size_bytes: xlsxBuf.length,
      created_at: store.utcNowIso(),
      download_count: 0,
      last_downloaded_at: null,
      report_data_json: JSON.stringify(deduped),
    })
  );

  // JSON
  if (task.report_json || deduped.length > 0) {
    const jsonId = crypto.randomUUID();
    const jsonFilename = `zop-${shortId}-${ts}.json`;
    const jsonContent = task.report_json || JSON.stringify({ records: deduped }, null, 2);
    const jsonBuf = Buffer.from(jsonContent, "utf-8");
    fs.writeFileSync(path.join(store.REPORTS_DIR, jsonFilename), jsonBuf);
    created.push(
      store.saveReportRecord({
        id: jsonId,
        task_id: task.id,
        owner_id: task.owner_id,
        format: "json",
        filename: jsonFilename,
        source_url: sourceUrl,
        record_count: deduped.length,
        size_bytes: jsonBuf.length,
        created_at: store.utcNowIso(),
        download_count: 0,
        last_downloaded_at: null,
        report_data_json: jsonContent,
      })
    );
  }

  return created;
}

export async function regenerateReportBuffer(
  report: ReportFileRecord
): Promise<{ buffer: Buffer; mimeType: string }> {
  let task = store.getTask(report.task_id);
  let records: Array<Record<string, unknown>> = [];

  if (report.report_data_json) {
    try {
      const parsed = JSON.parse(report.report_data_json);
      if (Array.isArray(parsed)) {
        records = parsed;
      } else if (Array.isArray(parsed?.records)) {
        records = parsed.records;
      }
    } catch {
      // Ignore parse failure
    }
  }

  if (records.length === 0 && task && Array.isArray(task.extracted_records)) {
    records = task.extracted_records;
  }

  // Fallback synthetic task if task was deleted or partially purged
  if (!task) {
    task = {
      id: report.task_id,
      owner_id: report.owner_id,
      instruction: "Autonomous research extract",
      target_url: report.source_url,
      objective: null,
      status: "completed",
      plan: [],
      current_step_index: 0,
      current_url: report.source_url,
      session_id: null,
      max_steps: 15,
      manual_takeover: false,
      created_at: report.created_at,
      started_at: report.created_at,
      completed_at: report.created_at,
      elapsed_ms: null,
      approval_wait_ms: 0,
      model_name: null,
      extracted_records: records,
      report_json: report.format === "json" ? report.report_data_json ?? null : null,
      report_ids: [report.id],
      error_stage: null,
      error_message: null,
      logs: [],
      verification: null,
    };
  }

  fs.mkdirSync(store.REPORTS_DIR, { recursive: true });
  const cachedFilePath = path.join(store.REPORTS_DIR, path.basename(report.filename));

  if (report.format === "xlsx") {
    const buf = await generateXlsxBuffer(task, records);
    try {
      fs.writeFileSync(cachedFilePath, buf);
    } catch {
      // Non-fatal cache write
    }
    return {
      buffer: buf,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };
  }

  if (report.format === "csv") {
    const csvContent = generateCsvContent(task, records);
    const buf = Buffer.from(csvContent, "utf-8");
    try {
      fs.writeFileSync(cachedFilePath, buf);
    } catch {
      // Non-fatal cache write
    }
    return {
      buffer: buf,
      mimeType: "text/csv; charset=utf-8",
    };
  }

  // JSON
  const jsonContent =
    report.report_data_json ||
    task.report_json ||
    JSON.stringify({ records }, null, 2);
  const buf = Buffer.from(jsonContent, "utf-8");
  try {
    fs.writeFileSync(cachedFilePath, buf);
  } catch {
    // Non-fatal cache write
  }
  return {
    buffer: buf,
    mimeType: "application/json; charset=utf-8",
  };
}
