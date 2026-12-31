import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  detectRequestedFormats,
  isValidReportFormat,
} from "./dataStructuring.ts";
import { verifyGeneratedDocument } from "./documentValidator.ts";
import {
  deduplicateStructuredRecords,
  generateDynamicCsvContent,
  generateExcelBuffer,
} from "./excelGenerator.ts";
import { generatePdfBuffer } from "./pdfGenerator.ts";
import * as store from "./store.ts";
import type { ReportFileRecord, ReportFormat, TaskRecord, TaskReport } from "./types.ts";
import { generateWordBuffer } from "./wordGenerator.ts";

export function getMimeTypeForFormat(format: ReportFormat): string {
  switch (format) {
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "pdf":
      return "application/pdf";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "csv":
      return "text/csv; charset=utf-8";
    case "json":
    default:
      return "application/json; charset=utf-8";
  }
}

function resolveSafeReportFilePath(filename: string): string {
  const safeName = path.basename(String(filename || "")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  const baseDir = path.resolve(store.REPORTS_DIR);
  const fullPath = path.resolve(baseDir, safeName);
  if (!fullPath.startsWith(baseDir + path.sep)) {
    throw new Error("Unsafe report destination path rejected.");
  }
  return fullPath;
}

function parseTaskReportJson(raw: string | null | undefined): TaskReport | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "task_id" in parsed) {
      return parsed as TaskReport;
    }
  } catch {
    // Ignore non-JSON or array payload
  }
  return null;
}

export async function renderDocumentBufferForFormat(
  format: ReportFormat,
  task: TaskRecord,
  records: Array<Record<string, unknown>>,
  options?: { overrideReportJson?: string | null }
): Promise<{ buffer: Buffer; mimeType: string; serializedDataJson: string }> {
  const deduped = deduplicateStructuredRecords(records);
  const taskReport = parseTaskReportJson(options?.overrideReportJson ?? task.report_json);
  const serializedDataJson = JSON.stringify(deduped);

  if (format === "xlsx") {
    const buffer = await generateExcelBuffer(task, deduped, taskReport);
    return { buffer, mimeType: getMimeTypeForFormat("xlsx"), serializedDataJson };
  }

  if (format === "pdf") {
    const buffer = await generatePdfBuffer(task, deduped, taskReport);
    return { buffer, mimeType: getMimeTypeForFormat("pdf"), serializedDataJson };
  }

  if (format === "docx") {
    const buffer = await generateWordBuffer(task, deduped, taskReport);
    return { buffer, mimeType: getMimeTypeForFormat("docx"), serializedDataJson };
  }

  if (format === "csv") {
    const csv = generateDynamicCsvContent(task, deduped, taskReport);
    return {
      buffer: Buffer.from(csv, "utf-8"),
      mimeType: getMimeTypeForFormat("csv"),
      serializedDataJson,
    };
  }

  const jsonContent =
    options?.overrideReportJson ||
    task.report_json ||
    JSON.stringify({ records: deduped }, null, 2);
  return {
    buffer: Buffer.from(jsonContent, "utf-8"),
    mimeType: getMimeTypeForFormat("json"),
    serializedDataJson: jsonContent,
  };
}

export async function generateAndStoreDocuments(
  task: TaskRecord,
  records: Array<Record<string, unknown>>,
  options?: {
    formats?: ReportFormat[];
    replaceExistingSameFormat?: boolean;
  }
): Promise<ReportFileRecord[]> {
  fs.mkdirSync(store.REPORTS_DIR, { recursive: true });
  const deduped = deduplicateStructuredRecords(records);

  const requestedFormats = detectRequestedFormats({
    instruction: task.instruction,
    additionalInstructions: task.additional_instructions,
    explicitFormats: options?.formats ?? task.requested_formats,
  });

  const existingForTask = store.listReportsForTask(task.id);
  const created: ReportFileRecord[] = [];
  const shortId = task.id.slice(0, 8);
  const ts = Date.now();
  const sourceUrl = task.target_url || task.current_url || null;

  for (const format of requestedFormats) {
    if (!isValidReportFormat(format)) continue;
    // Skip empty standalone JSON if neither report_json nor extracted records exist
    if (format === "json" && !task.report_json && deduped.length === 0) continue;

    const { buffer, mimeType, serializedDataJson } = await renderDocumentBufferForFormat(
      format,
      task,
      deduped
    );

    const validation = await verifyGeneratedDocument(format, buffer, {
      expectedRowCount: deduped.length,
    });
    if (!validation.valid) {
      throw new Error(
        `Generated ${format.toUpperCase()} document failed post-generation validation: ${validation.summary}`
      );
    }

    const filename = `zop-${shortId}-${ts}.${format}`;
    const safePath = resolveSafeReportFilePath(filename);
    fs.writeFileSync(safePath, buffer);

    // If explicitly regenerating an existing format on-demand, update or add cleanly
    const existingSame = options?.replaceExistingSameFormat
      ? existingForTask.find((r) => r.format === format)
      : undefined;

    const id = existingSame ? existingSame.id : crypto.randomUUID();
    const record = store.saveReportRecord({
      id,
      task_id: task.id,
      owner_id: task.owner_id,
      format,
      filename,
      source_url: sourceUrl,
      record_count: deduped.length,
      size_bytes: buffer.length,
      created_at: store.utcNowIso(),
      download_count: existingSame ? existingSame.download_count : 0,
      last_downloaded_at: existingSame ? existingSame.last_downloaded_at : null,
      report_data_json: serializedDataJson,
    });
    // Note: mimeType is used implicitly on download / validation
    void mimeType;
    created.push(record);
  }

  return created;
}

export async function regenerateDocumentBuffer(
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

  const format: ReportFormat = isValidReportFormat(report.format) ? report.format : "json";
  const { buffer, mimeType } = await renderDocumentBufferForFormat(format, task, records, {
    overrideReportJson:
      format === "json" ? report.report_data_json ?? task.report_json : task.report_json,
  });

  try {
    fs.mkdirSync(store.REPORTS_DIR, { recursive: true });
    const cachedFilePath = resolveSafeReportFilePath(report.filename);
    fs.writeFileSync(cachedFilePath, buffer);
  } catch {
    // Non-fatal cache write
  }

  return { buffer, mimeType };
}
