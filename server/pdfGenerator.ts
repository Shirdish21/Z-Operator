import fs from "node:fs";
import PDFDocument from "pdfkit";
import {
  buildDocumentPlan,
  isSafeHttpUrl,
  type DocumentPlan,
  type StructuredColumnSpec,
  type StructuredDataset,
} from "./dataStructuring.ts";
import type { TaskRecord, TaskReport } from "./types.ts";

interface FontFamilyConfig {
  regular: string;
  bold: string;
  mono: string;
  hasUnicodeTtf: boolean;
}

const FONT_CANDIDATES = {
  regular: [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "C:\\Windows\\Fonts\\segoeui.ttf",
    "C:\\Windows\\Fonts\\arial.ttf",
  ],
  bold: [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "C:\\Windows\\Fonts\\segoeuib.ttf",
    "C:\\Windows\\Fonts\\arialbd.ttf",
  ],
  mono: [
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
    "C:\\Windows\\Fonts\\consola.ttf",
  ],
};

function firstExistingFile(paths: string[]): string | null {
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // Ignore unreachable path
    }
  }
  return null;
}

function resolveFonts(doc: PDFKit.PDFDocument): FontFamilyConfig {
  const regPath = firstExistingFile(FONT_CANDIDATES.regular);
  const boldPath = firstExistingFile(FONT_CANDIDATES.bold);
  const monoPath = firstExistingFile(FONT_CANDIDATES.mono);

  if (regPath && boldPath) {
    try {
      doc.registerFont("ZopBody", regPath);
      doc.registerFont("ZopBold", boldPath);
      if (monoPath) {
        doc.registerFont("ZopMono", monoPath);
      }
      return {
        regular: "ZopBody",
        bold: "ZopBold",
        mono: monoPath ? "ZopMono" : "ZopBody",
        hasUnicodeTtf: true,
      };
    } catch {
      // Fall back to standard PDF fonts below
    }
  }

  return {
    regular: "Helvetica",
    bold: "Helvetica-Bold",
    mono: "Courier",
    hasUnicodeTtf: false,
  };
}

function sanitizePdfText(raw: unknown, hasUnicodeTtf: boolean): string {
  const str = raw === null || raw === undefined ? "" : String(raw);
  if (hasUnicodeTtf) return str;
  // Fallback transliteration only when TrueType Unicode font is unavailable
  return str
    .replaceAll("₹", "INR ")
    .replaceAll("€", "EUR ")
    .replaceAll("£", "GBP ")
    .replaceAll("¥", "JPY ")
    .replaceAll("•", "-")
    .replaceAll("—", "-")
    .replaceAll("–", "-")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

function formatCellValueForPdf(
  row: Record<string, unknown>,
  col: StructuredColumnSpec,
  hasUnicodeTtf: boolean
): string {
  const raw = row[col.key];
  if (raw === null || raw === undefined || raw === "") return "—";
  if (col.type === "currency" && typeof raw === "number") {
    const cur =
      typeof row.currency === "string" && row.currency.trim()
        ? row.currency
        : col.currencyCode || "";
    const formatted = raw.toLocaleString("en-US", {
      minimumFractionDigits: Number.isInteger(raw) ? 0 : 2,
      maximumFractionDigits: 2,
    });
    return sanitizePdfText(cur ? `${cur} ${formatted}` : formatted, hasUnicodeTtf);
  }
  if (col.type === "number" && typeof raw === "number") {
    return raw.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  if (col.type === "rating" && typeof raw === "number") {
    return raw.toFixed(1);
  }
  return sanitizePdfText(String(raw), hasUnicodeTtf);
}

function computeTableColumnWidths(
  columns: StructuredColumnSpec[],
  availableWidth: number
): number[] {
  if (columns.length === 0) return [];
  const rawWeights = columns.map((c) => {
    const base = Math.max(c.widthHint, c.header.length + 2);
    if (c.type === "currency" || c.type === "rating" || c.type === "status") {
      return Math.min(base, 16);
    }
    if (c.type === "url") return Math.min(base, 36);
    return Math.min(base, 40);
  });

  const totalWeight = rawWeights.reduce((a, b) => a + b, 0) || 1;
  const minColWidth = Math.min(52, availableWidth / columns.length);
  const widths = rawWeights.map((w) => Math.max(minColWidth, (w / totalWeight) * availableWidth));

  // Scale back proportionally so exact sum === availableWidth
  const sum = widths.reduce((a, b) => a + b, 0);
  return widths.map((w) => (w / sum) * availableWidth);
}

export async function generatePdfBuffer(
  task: TaskRecord,
  records: Array<Record<string, unknown>>,
  taskReport?: TaskReport | null
): Promise<Buffer> {
  const plan: DocumentPlan = buildDocumentPlan(task, records, { taskReport });

  const widestTableCols = plan.datasets.reduce(
    (max, ds) => Math.max(max, ds.columns.length),
    0
  );
  const useLandscape = widestTableCols >= 6;

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      layout: useLandscape ? "landscape" : "portrait",
      margins: { top: 48, bottom: 48, left: 40, right: 40 },
      bufferPages: true,
      info: {
        Title: plan.title,
        Author: "Z-Operator",
        Subject: plan.taskInstruction.slice(0, 200),
      },
    });

    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("error", (err) => reject(err));
    doc.on("end", () => resolve(Buffer.concat(chunks)));

    const fonts = resolveFonts(doc);
    const marginL = 40;
    const marginR = 40;
    const marginTop = 48;
    const marginBottom = 48;
    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const contentW = pageW - marginL - marginR;
    const maxY = pageH - marginBottom - 10;

    let cursorY = marginTop;

    const ensureSpace = (neededHeight: number): void => {
      if (cursorY + neededHeight > maxY) {
        doc.addPage();
        cursorY = marginTop;
      }
    };

    // Title Banner
    doc.save();
    doc.rect(marginL, cursorY, 4, 34).fill("#2563EB");
    doc.restore();

    doc
      .font(fonts.bold)
      .fontSize(17)
      .fillColor("#0F172A")
      .text(sanitizePdfText(plan.title, fonts.hasUnicodeTtf), marginL + 12, cursorY, {
        width: contentW - 12,
      });
    cursorY = doc.y + 3;

    doc
      .font(fonts.regular)
      .fontSize(9.5)
      .fillColor("#475569")
      .text(sanitizePdfText(plan.subtitle, fonts.hasUnicodeTtf), marginL + 12, cursorY, {
        width: contentW - 12,
      });
    cursorY = doc.y + 3;

    const safeSrc = isSafeHttpUrl(plan.sourceUrl);
    if (safeSrc) {
      doc
        .font(fonts.regular)
        .fontSize(8.5)
        .fillColor("#1D4ED8")
        .text(`Source: ${safeSrc}`, marginL + 12, cursorY, {
          width: contentW - 12,
          link: safeSrc,
          underline: true,
        });
      cursorY = doc.y + 4;
    }

    cursorY += 6;
    doc
      .strokeColor("#CBD5E1")
      .lineWidth(0.75)
      .moveTo(marginL, cursorY)
      .lineTo(marginL + contentW, cursorY)
      .stroke();
    cursorY += 12;

    const drawKeyValueRow = (pairs: Array<{ label: string; value: string }>) => {
      if (pairs.length === 0) return;
      const cols = Math.min(pairs.length, useLandscape ? 4 : 3);
      const boxGap = 8;
      const boxW = (contentW - boxGap * (cols - 1)) / cols;
      const boxH = 38;

      ensureSpace(boxH + 8);
      for (let i = 0; i < pairs.length; i++) {
        const colIdx = i % cols;
        if (i > 0 && colIdx === 0) {
          cursorY += boxH + 6;
          ensureSpace(boxH + 8);
        }
        const x = marginL + colIdx * (boxW + boxGap);
        const item = pairs[i];
        doc.save();
        doc
          .roundedRect(x, cursorY, boxW, boxH, 4)
          .fillAndStroke("#F8FAFC", "#E2E8F0");
        doc
          .font(fonts.bold)
          .fontSize(7.5)
          .fillColor("#64748B")
          .text(sanitizePdfText(item.label.toUpperCase(), fonts.hasUnicodeTtf), x + 8, cursorY + 7, {
            width: boxW - 16,
            lineBreak: false,
          });
        doc
          .font(fonts.bold)
          .fontSize(10)
          .fillColor("#0F172A")
          .text(sanitizePdfText(item.value, fonts.hasUnicodeTtf), x + 8, cursorY + 19, {
            width: boxW - 16,
            ellipsis: true,
            lineBreak: false,
          });
        doc.restore();
      }
      cursorY += boxH + 12;
    };

    const drawStructuredTable = (dataset: StructuredDataset) => {
      if (dataset.columns.length === 0) {
        ensureSpace(24);
        doc
          .font(fonts.regular)
          .fontSize(9.5)
          .fillColor("#64748B")
          .text("No structured tabular records available for this dataset.", marginL, cursorY, {
            width: contentW,
          });
        cursorY = doc.y + 10;
        return;
      }

      // Ultra-wide fallback (>10 columns): render clean structured cards per record instead of squashing columns
      if (dataset.columns.length > 10) {
        dataset.rows.forEach((row, idx) => {
          const titleVal = formatCellValueForPdf(row, dataset.columns[0], fonts.hasUnicodeTtf);
          const lines = dataset.columns.slice(1).map((col) => ({
            label: col.header,
            value: formatCellValueForPdf(row, col, fonts.hasUnicodeTtf),
          }));
          const estimatedH = 26 + lines.length * 14;
          ensureSpace(Math.min(estimatedH, 160));
          doc
            .font(fonts.bold)
            .fontSize(10.5)
            .fillColor("#0F172A")
            .text(`${idx + 1}. ${titleVal}`, marginL, cursorY, { width: contentW });
          cursorY = doc.y + 3;
          for (const kv of lines) {
            ensureSpace(16);
            doc
              .font(fonts.bold)
              .fontSize(8.5)
              .fillColor("#475569")
              .text(`${sanitizePdfText(kv.label, fonts.hasUnicodeTtf)}: `, marginL + 10, cursorY, {
                continued: true,
              });
            doc
              .font(fonts.regular)
              .fontSize(8.5)
              .fillColor("#0F172A")
              .text(kv.value, { width: contentW - 14 });
            cursorY = doc.y + 2;
          }
          cursorY += 8;
        });
        return;
      }

      const colWidths = computeTableColumnWidths(dataset.columns, contentW);
      const cellPadX = 5;
      const cellPadY = 5;
      const headerFontSize = 8.5;
      const bodyFontSize = dataset.columns.length >= 8 ? 7.8 : 8.5;

      const drawHeaderRow = () => {
        doc.font(fonts.bold).fontSize(headerFontSize);
        let headerH = 22;
        dataset.columns.forEach((col, i) => {
          const h = doc.heightOfString(sanitizePdfText(col.header, fonts.hasUnicodeTtf), {
            width: Math.max(20, colWidths[i] - cellPadX * 2),
          });
          if (h + cellPadY * 2 > headerH) headerH = h + cellPadY * 2;
        });

        ensureSpace(headerH + 18);
        doc.save();
        doc.rect(marginL, cursorY, contentW, headerH).fill("#0F172A");
        doc.restore();

        let x = marginL;
        dataset.columns.forEach((col, i) => {
          doc
            .font(fonts.bold)
            .fontSize(headerFontSize)
            .fillColor("#FFFFFF")
            .text(
              sanitizePdfText(col.header, fonts.hasUnicodeTtf),
              x + cellPadX,
              cursorY + cellPadY,
              {
                width: Math.max(20, colWidths[i] - cellPadX * 2),
                align: col.align === "right" ? "right" : "left",
              }
            );
          x += colWidths[i];
        });
        cursorY += headerH;
      };

      drawHeaderRow();

      for (let rIdx = 0; rIdx < dataset.rows.length; rIdx++) {
        const row = dataset.rows[rIdx];
        doc.font(fonts.regular).fontSize(bodyFontSize);

        const cellTexts = dataset.columns.map((col) =>
          formatCellValueForPdf(row, col, fonts.hasUnicodeTtf)
        );

        let rowH = 19;
        dataset.columns.forEach((_col, i) => {
          const measured = doc.heightOfString(cellTexts[i], {
            width: Math.max(20, colWidths[i] - cellPadX * 2),
          });
          const total = Math.min(measured + cellPadY * 2, maxY - marginTop - 40);
          if (total > rowH) rowH = total;
        });

        if (cursorY + rowH > maxY) {
          doc.addPage();
          cursorY = marginTop;
          drawHeaderRow();
        }

        doc.save();
        doc
          .rect(marginL, cursorY, contentW, rowH)
          .fillAndStroke(rIdx % 2 === 1 ? "#F8FAFC" : "#FFFFFF", "#E2E8F0");
        doc.restore();

        let x = marginL;
        dataset.columns.forEach((col, i) => {
          const w = colWidths[i];
          const textW = Math.max(20, w - cellPadX * 2);
          const text = cellTexts[i];
          const urlVal = col.type === "url" ? isSafeHttpUrl(row[col.key]) : null;
          doc
            .font(fonts.regular)
            .fontSize(bodyFontSize)
            .fillColor(urlVal ? "#1D4ED8" : "#0F172A")
            .text(text, x + cellPadX, cursorY + cellPadY, {
              width: textW,
              height: rowH - cellPadY,
              align: col.align === "right" ? "right" : col.align === "center" ? "center" : "left",
              link: urlVal || undefined,
              underline: Boolean(urlVal),
              ellipsis: true,
            });
          x += w;
        });

        cursorY += rowH;
      }

      cursorY += 12;
    };

    // Render ordered DocumentPlan sections cleanly
    for (let sIdx = 0; sIdx < plan.sections.length; sIdx++) {
      const sec = plan.sections[sIdx];
      if (sec.pageBreakBefore && cursorY > marginTop + 20) {
        doc.addPage();
        cursorY = marginTop;
      }

      // Orphan-heading guard
      ensureSpace(56);
      doc
        .font(fonts.bold)
        .fontSize(sec.level === 1 ? 13 : 11)
        .fillColor(sec.level === 1 ? "#0F172A" : "#1E293B")
        .text(sanitizePdfText(sec.heading, fonts.hasUnicodeTtf), marginL, cursorY, {
          width: contentW,
        });
      cursorY = doc.y + 4;

      if (sec.keyValues && sec.keyValues.length > 0) {
        drawKeyValueRow(sec.keyValues);
      }

      if (sec.paragraphs && sec.paragraphs.length > 0) {
        for (const para of sec.paragraphs) {
          const cleanPara = sanitizePdfText(para, fonts.hasUnicodeTtf);
          doc.font(fonts.regular).fontSize(9.5);
          const pH = doc.heightOfString(cleanPara, { width: contentW, lineGap: 2 });
          if (cursorY + Math.min(pH, 70) > maxY) {
            doc.addPage();
            cursorY = marginTop;
          }
          doc
            .font(fonts.regular)
            .fontSize(9.5)
            .fillColor("#1E293B")
            .text(cleanPara, marginL, cursorY, { width: contentW, lineGap: 2 });
          cursorY = doc.y + 6;
        }
      }

      if (sec.bullets && sec.bullets.length > 0) {
        for (const b of sec.bullets) {
          const line = sanitizePdfText(`•  ${b}`, fonts.hasUnicodeTtf);
          doc.font(fonts.regular).fontSize(9);
          const bH = doc.heightOfString(line, { width: contentW - 10 });
          ensureSpace(bH + 4);
          doc
            .font(fonts.regular)
            .fontSize(9)
            .fillColor("#334155")
            .text(line, marginL + 8, cursorY, { width: contentW - 10 });
          cursorY = doc.y + 3;
        }
        cursorY += 6;
      }

      if (sec.table) {
        drawStructuredTable(sec.table);
      }
    }

    // Stamp consistent header (pages 2+) and footer ("Page X of Y") across every page
    const pageRange = doc.bufferedPageRange();
    const totalPages = pageRange.count;
    for (let i = 0; i < totalPages; i++) {
      doc.switchToPage(pageRange.start + i);
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;

      if (i > 0) {
        doc
          .font(fonts.regular)
          .fontSize(7.5)
          .fillColor("#94A3B8")
          .text(sanitizePdfText(plan.title, fonts.hasUnicodeTtf), marginL, 20, {
            width: contentW,
            ellipsis: true,
            lineBreak: false,
          });
      }

      const footerY = doc.page.height - 28;
      doc
        .strokeColor("#E2E8F0")
        .lineWidth(0.5)
        .moveTo(marginL, footerY - 6)
        .lineTo(marginL + contentW, footerY - 6)
        .stroke();

      doc
        .font(fonts.regular)
        .fontSize(8)
        .fillColor("#64748B")
        .text("Z-Operator • Verified Extraction Report", marginL, footerY, {
          width: contentW * 0.65,
          lineBreak: false,
        });
      doc
        .font(fonts.regular)
        .fontSize(8)
        .fillColor("#64748B")
        .text(`Page ${i + 1} of ${totalPages}`, marginL + contentW * 0.65, footerY, {
          width: contentW * 0.35,
          align: "right",
          lineBreak: false,
        });

      doc.page.margins.bottom = savedBottom;
    }

    doc.end();
  });
}
