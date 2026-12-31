import {
  generateAndStoreDocuments,
  regenerateDocumentBuffer,
} from "./documentGenerator.ts";
import {
  deduplicateStructuredRecords,
  generateDynamicCsvContent,
  generateExcelBuffer,
} from "./excelGenerator.ts";
import type { ReportFileRecord, ReportFormat, TaskRecord } from "./types.ts";

export function deduplicateRecords(
  records: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return deduplicateStructuredRecords(records);
}

export function generateCsvContent(
  task: TaskRecord,
  records: Array<Record<string, unknown>>
): string {
  return generateDynamicCsvContent(task, records);
}

export async function generateXlsxBuffer(
  task: TaskRecord,
  records: Array<Record<string, unknown>>
): Promise<Buffer> {
  return generateExcelBuffer(task, records);
}

export async function generateAndStoreReports(
  task: TaskRecord,
  records: Array<Record<string, unknown>>,
  options?: {
    formats?: ReportFormat[];
    replaceExistingSameFormat?: boolean;
  }
): Promise<ReportFileRecord[]> {
  return generateAndStoreDocuments(task, records, options);
}

export async function regenerateReportBuffer(
  report: ReportFileRecord
): Promise<{ buffer: Buffer; mimeType: string }> {
  return regenerateDocumentBuffer(report);
}
