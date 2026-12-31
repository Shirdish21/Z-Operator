import zlib from "node:zlib";
import ExcelJS from "exceljs";
import type { ReportFormat } from "./types.ts";

export interface DocumentValidationResult {
  valid: boolean;
  format: ReportFormat;
  sizeBytes: number;
  summary: string;
  details?: Record<string, unknown>;
  error?: string;
}

interface ZipEntryMeta {
  filename: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/**
 * Lightweight pure-Node ZIP reader used to inspect generated OOXML (.xlsx / .docx) buffers
 * and confirm required archive entries & document XML integrity without external unzip binaries.
 */
function parseZipEntries(buf: Buffer): ZipEntryMeta[] {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from tail
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid OOXML archive: missing ZIP End-of-Central-Directory record.");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries: ZipEntryMeta[] = [];

  let cursor = centralDirOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (
      cursor + 46 > buf.length ||
      buf[cursor] !== 0x50 ||
      buf[cursor + 1] !== 0x4b ||
      buf[cursor + 2] !== 0x01 ||
      buf[cursor + 3] !== 0x02
    ) {
      throw new Error("Corrupt ZIP central directory header.");
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fnameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const filename = buf.toString("utf-8", cursor + 46, cursor + 46 + fnameLen);

    entries.push({
      filename,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor += 46 + fnameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntryText(buf: Buffer, entry: ZipEntryMeta): string {
  const lh = entry.localHeaderOffset;
  if (
    lh + 30 > buf.length ||
    buf[lh] !== 0x50 ||
    buf[lh + 1] !== 0x4b ||
    buf[lh + 2] !== 0x03 ||
    buf[lh + 3] !== 0x04
  ) {
    throw new Error(`Invalid local file header for ZIP entry "${entry.filename}".`);
  }
  const fnameLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + fnameLen + extraLen;
  const slice = buf.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.compressionMethod === 0) {
    return slice.toString("utf-8");
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(slice).toString("utf-8");
  }
  throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for "${entry.filename}".`);
}

export async function verifyGeneratedDocument(
  format: ReportFormat,
  buf: Buffer,
  options?: { expectedRowCount?: number }
): Promise<DocumentValidationResult> {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return {
      valid: false,
      format,
      sizeBytes: 0,
      summary: `Generated ${format.toUpperCase()} buffer is empty.`,
      error: "empty_buffer",
    };
  }

  try {
    if (format === "csv") {
      const text = buf.toString("utf-8").trim();
      const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
      if (lines.length === 0) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated CSV contains no lines.",
          error: "empty_csv",
        };
      }
      return {
        valid: true,
        format,
        sizeBytes: buf.length,
        summary: `Verified CSV (${lines.length} line(s), ${buf.length} bytes).`,
        details: { lineCount: lines.length },
      };
    }

    if (format === "json") {
      const parsed = JSON.parse(buf.toString("utf-8"));
      return {
        valid: true,
        format,
        sizeBytes: buf.length,
        summary: `Verified JSON (${buf.length} bytes).`,
        details: {
          recordCount: Array.isArray(parsed?.records)
            ? parsed.records.length
            : Array.isArray(parsed)
              ? parsed.length
              : 0,
        },
      };
    }

    if (format === "xlsx") {
      if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated XLSX does not have a valid OOXML ZIP signature.",
          error: "invalid_xlsx_signature",
        };
      }
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
      if (wb.worksheets.length === 0) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated XLSX contains zero worksheets.",
          error: "no_worksheets",
        };
      }
      const firstSheet = wb.worksheets[0];
      const headerCount = firstSheet.getRow(1).actualCellCount;
      if (headerCount === 0) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated XLSX primary worksheet has an empty header row.",
          error: "empty_headers",
        };
      }
      const minExpectedRows = options?.expectedRowCount ? 1 + options.expectedRowCount : 1;
      if (firstSheet.actualRowCount < minExpectedRows) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: `Generated XLSX row count (${firstSheet.actualRowCount}) is below expected (${minExpectedRows}).`,
          error: "row_count_mismatch",
        };
      }
      return {
        valid: true,
        format,
        sizeBytes: buf.length,
        summary: `Verified XLSX (${wb.worksheets.length} sheet(s), ${firstSheet.actualRowCount} rows, ${headerCount} columns).`,
        details: {
          worksheetNames: wb.worksheets.map((w) => w.name),
          primaryRowCount: firstSheet.actualRowCount,
          primaryColumnCount: headerCount,
        },
      };
    }

    if (format === "pdf") {
      const head = buf.subarray(0, 8).toString("ascii");
      const tail = buf.subarray(Math.max(0, buf.length - 64)).toString("ascii");
      if (!head.startsWith("%PDF-")) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated PDF is missing %PDF- header.",
          error: "invalid_pdf_header",
        };
      }
      if (!tail.includes("%%EOF")) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated PDF is missing %%EOF trailer.",
          error: "truncated_pdf",
        };
      }
      const asciiScan = buf.toString("latin1");
      const pageMatches = asciiScan.match(/\/Type\s*\/Page\b/g);
      const pageCount = pageMatches ? pageMatches.length : 0;
      if (pageCount === 0) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated PDF contains 0 pages.",
          error: "zero_pdf_pages",
        };
      }
      return {
        valid: true,
        format,
        sizeBytes: buf.length,
        summary: `Verified PDF (${pageCount} page(s), ${buf.length} bytes).`,
        details: { pageCount },
      };
    }

    if (format === "docx") {
      if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated DOCX does not have a valid OOXML ZIP signature.",
          error: "invalid_docx_signature",
        };
      }
      const entries = parseZipEntries(buf);
      const byName = new Map(entries.map((e) => [e.filename, e]));
      const docEntry = byName.get("word/document.xml");
      const typesEntry = byName.get("[Content_Types].xml");
      if (!docEntry || !typesEntry) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated DOCX is missing required word/document.xml or [Content_Types].xml.",
          error: "missing_ooxml_parts",
        };
      }
      const docXml = readZipEntryText(buf, docEntry);
      if (!docXml.includes("<w:body") || !docXml.includes("<w:p")) {
        return {
          valid: false,
          format,
          sizeBytes: buf.length,
          summary: "Generated DOCX word/document.xml lacks valid paragraph content.",
          error: "empty_docx_body",
        };
      }
      const hasTables = docXml.includes("<w:tbl");
      const hasHeadings = /w:val="Heading[123]"|w:val="Title"/i.test(docXml);
      return {
        valid: true,
        format,
        sizeBytes: buf.length,
        summary: `Verified DOCX (${entries.length} OOXML parts, headings=${hasHeadings}, tables=${hasTables}).`,
        details: {
          entryCount: entries.length,
          hasTables,
          hasHeadings,
          hasHeaders: Array.from(byName.keys()).some((n) => /^word\/header\d+\.xml$/.test(n)),
          hasFooters: Array.from(byName.keys()).some((n) => /^word\/footer\d+\.xml$/.test(n)),
        },
      };
    }

    return {
      valid: false,
      format,
      sizeBytes: buf.length,
      summary: `Unsupported report format: ${format}`,
      error: "unsupported_format",
    };
  } catch (err) {
    return {
      valid: false,
      format,
      sizeBytes: buf.length,
      summary: `Verification failed for ${format.toUpperCase()}: ${err instanceof Error ? err.message : String(err)}`,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function extractDocxDocumentXmlForTesting(buf: Buffer): string {
  const entries = parseZipEntries(buf);
  const docEntry = entries.find((e) => e.filename === "word/document.xml");
  if (!docEntry) throw new Error("word/document.xml not found");
  return readZipEntryText(buf, docEntry);
}

export function extractDocxZipFilenamesForTesting(buf: Buffer): string[] {
  return parseZipEntries(buf).map((e) => e.filename);
}
