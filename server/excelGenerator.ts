import ExcelJS from "exceljs";
import {
  buildDocumentPlan,
  isSafeHttpUrl,
  type StructuredColumnSpec,
  type StructuredDataset,
} from "./dataStructuring.ts";
import { computeRecordMergeKey, mergeTwoRecords } from "./researchUtils.ts";
import type { TaskRecord, TaskReport } from "./types.ts";

export function sanitizeSpreadsheetCell(value: unknown): string {
  const str =
    value === null || value === undefined
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

export function escapeCsvCell(value: unknown): string {
  const safe = sanitizeSpreadsheetCell(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function sanitizeWorksheetName(rawName: string, used: Set<string>): string {
  let cleaned = String(rawName || "Data")
    .replace(/[:\\/?*\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) cleaned = "Data";
  if (cleaned.length > 31) cleaned = cleaned.slice(0, 31).trim();
  let candidate = cleaned;
  let counter = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${counter++})`;
    candidate = `${cleaned.slice(0, Math.max(1, 31 - suffix.length)).trim()}${suffix}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function getCurrencyNumFmt(currencyCode?: string): string {
  switch ((currencyCode || "").toUpperCase()) {
    case "INR":
      return "₹#,##0.00";
    case "USD":
      return "$#,##0.00";
    case "EUR":
      return "€#,##0.00";
    case "GBP":
      return "£#,##0.00";
    case "JPY":
      return "¥#,##0";
    default:
      return "#,##0.00";
  }
}

function getStatusFillColor(status: string): string | null {
  const lower = status.toLowerCase();
  if (lower === "verified" || lower === "in stock" || lower === "resolved" || lower === "completed") {
    return "FFD1FAE5";
  }
  if (lower === "partial" || lower === "pending" || lower === "in progress") {
    return "FFFEF3C7";
  }
  if (lower === "unavailable" || lower === "out of stock" || lower === "closed" || lower === "failed") {
    return "FFFFE4E6";
  }
  if (lower === "unverified") return "FFE2E8F0";
  if (lower === "skipped") return "FFF1F5F9";
  if (lower === "inspected" || lower === "discovered" || lower === "open" || lower === "new") {
    return "FFE0F2FE";
  }
  return null;
}

function applyThinBorder(cell: ExcelJS.Cell): void {
  cell.border = {
    top: { style: "thin", color: { argb: "FFE2E8F0" } },
    left: { style: "thin", color: { argb: "FFE2E8F0" } },
    bottom: { style: "thin", color: { argb: "FFE2E8F0" } },
    right: { style: "thin", color: { argb: "FFE2E8F0" } },
  };
}

function populateDataWorksheet(
  sheet: ExcelJS.Worksheet,
  dataset: StructuredDataset,
  task: TaskRecord,
  generatedAtIso: string
): void {
  const columns: StructuredColumnSpec[] = dataset.columns;

  if (columns.length === 0) {
    sheet.columns = [
      { header: "Task ID", key: "task_id", width: 38 },
      { header: "Generated At (UTC)", key: "generated_at", width: 26 },
      { header: "Source URL", key: "source_url", width: 44 },
      { header: "Status", key: "verification_status", width: 18 },
      { header: "Notes", key: "message", width: 54 },
    ];
    const row = sheet.addRow({
      task_id: task.id,
      generated_at: generatedAtIso,
      source_url: task.target_url || task.current_url || "",
      verification_status: task.verification?.passed ? "verified" : "unverified",
      message: task.verification?.summary || "No records extracted.",
    });
    const safeSrc = isSafeHttpUrl(task.target_url || task.current_url || "");
    if (safeSrc) {
      const cell = row.getCell("source_url");
      cell.value = { text: safeSrc, hyperlink: safeSrc };
      cell.font = { name: "Calibri", size: 10, color: { argb: "FF1D4ED8" }, underline: true };
    }
    row.eachCell((c) => applyThinBorder(c));
  } else {
    sheet.columns = columns.map((col) => ({
      header: col.header,
      key: col.key,
      width: Math.min(Math.max(col.widthHint, 12), col.type === "url" ? 56 : 46),
    }));

    const colWidths = columns.map((col) => col.header.length + 4);

    dataset.rows.forEach((rowObj, rowIdx) => {
      const values: Record<string, unknown> = {};
      for (const col of columns) {
        const raw = rowObj[col.key];
        if (typeof raw === "number" && Number.isFinite(raw)) {
          values[col.key] = raw;
        } else {
          values[col.key] = sanitizeSpreadsheetCell(raw ?? "");
        }
      }

      const addedRow = sheet.addRow(values);
      let maxWrappedLines = 1;

      columns.forEach((col, colIdx) => {
        const cell = addedRow.getCell(col.key);
        const rawVal = rowObj[col.key];

        cell.font = { name: "Calibri", size: 10, color: { argb: "FF0F172A" } };
        applyThinBorder(cell);

        if (rowIdx % 2 === 1) {
          cell.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: { argb: "FFF8FAFC" },
          };
        }

        if (col.type === "url") {
          const safeUrl = isSafeHttpUrl(rawVal);
          if (safeUrl) {
            cell.value = { text: safeUrl, hyperlink: safeUrl };
            cell.font = { name: "Calibri", size: 10, color: { argb: "FF1D4ED8" }, underline: true };
          }
        }

        if (col.type === "currency" && typeof rawVal === "number") {
          const rowCur =
            typeof rowObj.currency === "string" && rowObj.currency.trim()
              ? rowObj.currency
              : col.currencyCode;
          cell.numFmt = getCurrencyNumFmt(rowCur);
        } else if (col.type === "number" && typeof rawVal === "number") {
          cell.numFmt = Number.isInteger(rawVal) ? "#,##0" : "#,##0.00";
        } else if (col.type === "rating" && typeof rawVal === "number") {
          cell.numFmt = "0.0";
        }

        if (col.type === "status") {
          const statusVal = String(rawVal ?? "").trim();
          const fillArgb = statusVal ? getStatusFillColor(statusVal) : null;
          if (fillArgb) {
            cell.fill = {
              type: "pattern",
              pattern: "solid",
              fgColor: { argb: fillArgb },
            };
            cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F172A" } };
          }
        }

        cell.alignment = {
          vertical: "top",
          horizontal: col.align,
          wrapText: true,
        };

        const displayText =
          cell.value && typeof cell.value === "object" && "text" in cell.value
            ? String((cell.value as { text: unknown }).text ?? "")
            : String(rawVal ?? "");
        if (displayText.length + 3 > colWidths[colIdx]) {
          colWidths[colIdx] = displayText.length + 3;
        }
        const effectiveColW = Math.min(Math.max(colWidths[colIdx], 14), col.type === "url" ? 56 : 46);
        const explicitLines = displayText.split("\n");
        let wrappedForCell = 0;
        for (const l of explicitLines) {
          wrappedForCell += Math.max(1, Math.ceil(l.length / Math.max(10, effectiveColW - 3)));
        }
        if (wrappedForCell > maxWrappedLines) maxWrappedLines = wrappedForCell;
      });

      addedRow.height = Math.min(180, Math.max(20, maxWrappedLines * 14 + 6));
    });

    sheet.columns.forEach((col, colIdx) => {
      const spec = columns[colIdx];
      const maxW = spec.type === "url" ? 56 : 46;
      const minW = spec.type === "currency" || spec.type === "rating" || spec.type === "status" ? 13 : 14;
      col.width = Math.min(Math.max(colWidths[colIdx], minW), maxW);
    });

    if (dataset.rows.length > 0) {
      sheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: 1, column: columns.length },
      };
    }
  }

  const headerRow = sheet.getRow(1);
  headerRow.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF0F172A" },
  };
  headerRow.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
  headerRow.height = 26;
  headerRow.eachCell((cell) => {
    cell.border = {
      top: { style: "thin", color: { argb: "FF0F172A" } },
      left: { style: "thin", color: { argb: "FF1E293B" } },
      bottom: { style: "medium", color: { argb: "FF334155" } },
      right: { style: "thin", color: { argb: "FF1E293B" } },
    };
  });
  sheet.views = [{ state: "frozen", ySplit: 1 }];
}

export async function generateExcelBuffer(
  task: TaskRecord,
  records: Array<Record<string, unknown>>,
  taskReport?: TaskReport | null
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Z-Operator";
  workbook.created = new Date();

  const plan = buildDocumentPlan(task, records, { taskReport });
  const usedSheetNames = new Set<string>();

  for (const ds of plan.datasets) {
    const sheetTitle = sanitizeWorksheetName(ds.name, usedSheetNames);
    const sheet = workbook.addWorksheet(sheetTitle);
    populateDataWorksheet(sheet, ds, task, plan.generatedAtIso);
  }

  if (plan.includeAuditSummary) {
    const summaryTitle = sanitizeWorksheetName("Summary", usedSheetNames);
    const summarySheet = workbook.addWorksheet(summaryTitle);
    summarySheet.columns = [
      { header: "Metric / Field", key: "field", width: 34 },
      { header: "Value", key: "value", width: 76 },
    ];
    const sHeader = summarySheet.getRow(1);
    sHeader.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFFFFFFF" } };
    sHeader.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF1E1B4B" },
    };
    sHeader.height = 24;
    summarySheet.views = [{ state: "frozen", ySplit: 1 }];

    const stats = task.research_stats;
    const summaryRows: Array<{ field: string; value: unknown }> = [
      { field: "Report Title", value: sanitizeSpreadsheetCell(plan.title) },
      { field: "Task ID", value: sanitizeSpreadsheetCell(task.id) },
      { field: "Instruction", value: sanitizeSpreadsheetCell(task.instruction) },
      { field: "Source URL", value: sanitizeSpreadsheetCell(plan.sourceUrl || "") },
      { field: "Task Status", value: sanitizeSpreadsheetCell(task.status) },
      { field: "Generated At (UTC)", value: plan.generatedAtIso },
      { field: "Unique Records Exported", value: records.length },
      { field: "Datasets / Sheets Included", value: plan.datasets.map((d) => d.name).join(", ") },
    ];
    if (stats) {
      summaryRows.push(
        { field: "Discovered Candidates", value: stats.discovered ?? 0 },
        { field: "Inspected Candidates", value: stats.inspected ?? 0 },
        { field: "Verified Records", value: stats.verified ?? 0 },
        { field: "Unavailable Records", value: stats.unavailable ?? 0 },
        { field: "Pages Visited", value: stats.pages_visited ?? 0 }
      );
    }
    if (plan.executiveSummary) {
      summaryRows.push({ field: "Executive Summary", value: sanitizeSpreadsheetCell(plan.executiveSummary) });
    }
    if (plan.limitations.length > 0) {
      summaryRows.push({ field: "Limitations & Notes", value: sanitizeSpreadsheetCell(plan.limitations.join(" | ")) });
    }

    for (const item of summaryRows) {
      const r = summarySheet.addRow(item);
      r.eachCell((cell) => {
        cell.font = { name: "Calibri", size: 10 };
        cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };
        applyThinBorder(cell);
      });
    }
  }

  const candidates = task.research_candidates || [];
  if (candidates.length > 0) {
    const queueTitle = sanitizeWorksheetName("Research Queue", usedSheetNames);
    const queueSheet = workbook.addWorksheet(queueTitle);
    queueSheet.columns = [
      { header: "Item Name", key: "name", width: 42 },
      { header: "Status", key: "status", width: 16 },
      { header: "URL", key: "url", width: 56 },
      { header: "Note", key: "note", width: 46 },
      { header: "Discovered At (UTC)", key: "discovered_at", width: 24 },
    ];
    const qHeader = queueSheet.getRow(1);
    qHeader.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFFFFFFF" } };
    qHeader.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF0F172A" },
    };
    qHeader.height = 24;
    queueSheet.views = [{ state: "frozen", ySplit: 1 }];

    for (const c of candidates) {
      const r = queueSheet.addRow({
        name: sanitizeSpreadsheetCell(c.name),
        status: c.status,
        url: sanitizeSpreadsheetCell(c.url),
        note: sanitizeSpreadsheetCell(c.note || ""),
        discovered_at: c.discovered_at,
      });
      r.eachCell((cell) => {
        cell.font = { name: "Calibri", size: 10 };
        cell.alignment = { vertical: "top", wrapText: true };
        applyThinBorder(cell);
      });
      const safeUrl = isSafeHttpUrl(c.url);
      if (safeUrl) {
        const urlCell = r.getCell("url");
        urlCell.value = { text: safeUrl, hyperlink: safeUrl };
        urlCell.font = { name: "Calibri", size: 10, color: { argb: "FF1D4ED8" }, underline: true };
      }
      const fillArgb = getStatusFillColor(c.status);
      if (fillArgb) {
        const stCell = r.getCell("status");
        stCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fillArgb } };
        stCell.font = { name: "Calibri", size: 10, bold: true };
      }
    }
  }

  const raw = await workbook.xlsx.writeBuffer();
  return Buffer.from(raw);
}

export function generateDynamicCsvContent(
  task: TaskRecord,
  records: Array<Record<string, unknown>>,
  taskReport?: TaskReport | null
): string {
  const plan = buildDocumentPlan(task, records, { taskReport });
  const ds = plan.datasets[0];

  if (!ds || ds.columns.length === 0) {
    return [
      "Task ID,Generated At,Source URL,Verification Status,Note",
      [
        escapeCsvCell(task.id),
        escapeCsvCell(plan.generatedAtIso),
        escapeCsvCell(plan.sourceUrl || ""),
        escapeCsvCell(task.verification?.passed ? "verified" : "unverified"),
        escapeCsvCell(task.verification?.summary || "No records extracted."),
      ].join(","),
    ].join("\r\n");
  }

  const headerLine = ds.columns.map((c) => escapeCsvCell(c.header)).join(",");
  const lines = [headerLine];
  for (const row of ds.rows) {
    lines.push(ds.columns.map((col) => escapeCsvCell(row[col.key] ?? "")).join(","));
  }
  return lines.join("\r\n");
}

export function deduplicateStructuredRecords(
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
