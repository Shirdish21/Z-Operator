import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  Header,
  HeadingLevel,
  Packer,
  PageNumber,
  PageOrientation,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import {
  buildDocumentPlan,
  isSafeHttpUrl,
  type DocumentPlan,
  type StructuredColumnSpec,
  type StructuredDataset,
} from "./dataStructuring.ts";
import type { TaskRecord, TaskReport } from "./types.ts";

function formatCellValueForWord(
  row: Record<string, unknown>,
  col: StructuredColumnSpec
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
    return cur ? `${cur} ${formatted}` : formatted;
  }
  if (col.type === "number" && typeof raw === "number") {
    return raw.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  if (col.type === "rating" && typeof raw === "number") {
    return raw.toFixed(1);
  }
  return String(raw);
}

function computeDocxColWidthsTwips(
  columns: StructuredColumnSpec[],
  printableWidthTwips: number
): number[] {
  if (columns.length === 0) return [];
  const weights = columns.map((c) => {
    const base = Math.max(c.widthHint, c.header.length + 2);
    if (c.type === "currency" || c.type === "rating" || c.type === "status") {
      return Math.min(base, 16);
    }
    if (c.type === "url") return Math.min(base, 36);
    return Math.min(base, 40);
  });
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const rawWidths = weights.map((w) => Math.max(950, Math.round((w / total) * printableWidthTwips)));
  const sum = rawWidths.reduce((a, b) => a + b, 0);
  // Adjust proportionally to match printableWidthTwips cleanly
  const scaled = rawWidths.map((w) => Math.round((w / sum) * printableWidthTwips));
  const diff = printableWidthTwips - scaled.reduce((a, b) => a + b, 0);
  if (scaled.length > 0) scaled[0] += diff;
  return scaled;
}

const THIN_CELL_BORDERS = {
  top: { style: BorderStyle.SINGLE, size: 4, color: "CBD5E1" },
  bottom: { style: BorderStyle.SINGLE, size: 4, color: "CBD5E1" },
  left: { style: BorderStyle.SINGLE, size: 4, color: "CBD5E1" },
  right: { style: BorderStyle.SINGLE, size: 4, color: "CBD5E1" },
};

function buildWordTable(
  dataset: StructuredDataset,
  printableWidthTwips: number
): Table | Paragraph {
  if (dataset.columns.length === 0) {
    return new Paragraph({
      text: "No structured tabular records available for this dataset.",
      spacing: { after: 160 },
    });
  }

  const colWidths = computeDocxColWidthsTwips(dataset.columns, printableWidthTwips);

  const headerRow = new TableRow({
    tableHeader: true,
    cantSplit: true,
    children: dataset.columns.map(
      (col, idx) =>
        new TableCell({
          width: { size: colWidths[idx], type: WidthType.DXA },
          shading: { fill: "0F172A", type: ShadingType.CLEAR, color: "auto" },
          borders: {
            top: { style: BorderStyle.SINGLE, size: 6, color: "0F172A" },
            bottom: { style: BorderStyle.SINGLE, size: 8, color: "334155" },
            left: { style: BorderStyle.SINGLE, size: 4, color: "1E293B" },
            right: { style: BorderStyle.SINGLE, size: 4, color: "1E293B" },
          },
          margins: { top: 100, bottom: 100, left: 120, right: 120 },
          children: [
            new Paragraph({
              alignment:
                col.align === "right"
                  ? AlignmentType.RIGHT
                  : col.align === "center"
                    ? AlignmentType.CENTER
                    : AlignmentType.LEFT,
              children: [
                new TextRun({
                  text: col.header,
                  bold: true,
                  color: "FFFFFF",
                  size: 20, // 10pt
                  font: "Calibri",
                }),
              ],
            }),
          ],
        })
    ),
  });

  const dataRows = dataset.rows.map((row, rIdx) => {
    const rowShading = rIdx % 2 === 1 ? "F8FAFC" : "FFFFFF";
    return new TableRow({
      cantSplit: true,
      children: dataset.columns.map((col, idx) => {
        const display = formatCellValueForWord(row, col);
        const safeUrl = col.type === "url" ? isSafeHttpUrl(row[col.key]) : null;
        const align =
          col.align === "right"
            ? AlignmentType.RIGHT
            : col.align === "center"
              ? AlignmentType.CENTER
              : AlignmentType.LEFT;

        const paragraphChild = safeUrl
          ? new ExternalHyperlink({
              link: safeUrl,
              children: [
                new TextRun({
                  text: display,
                  style: "Hyperlink",
                  color: "1D4ED8",
                  underline: {},
                  size: 19,
                  font: "Calibri",
                }),
              ],
            })
          : new TextRun({
              text: display,
              color: "0F172A",
              size: 19, // 9.5pt
              font: "Calibri",
            });

        return new TableCell({
          width: { size: colWidths[idx], type: WidthType.DXA },
          shading: { fill: rowShading, type: ShadingType.CLEAR, color: "auto" },
          borders: THIN_CELL_BORDERS,
          margins: { top: 80, bottom: 80, left: 120, right: 120 },
          children: [
            new Paragraph({
              alignment: align,
              spacing: { before: 0, after: 0, line: 260 },
              children: [paragraphChild],
            }),
          ],
        });
      }),
    });
  });

  return new Table({
    width: { size: printableWidthTwips, type: WidthType.DXA },
    columnWidths: colWidths,
    layout: TableLayoutType.FIXED,
    rows: [headerRow, ...dataRows],
  });
}

export async function generateWordBuffer(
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

  // US Letter: 12240 x 15840 twips. Margin 1080 twips (0.75 in) each side.
  const marginTwips = 1080;
  const pageWidthTwips = useLandscape ? 15840 : 12240;
  const pageHeightTwips = useLandscape ? 12240 : 15840;
  const printableWidthTwips = pageWidthTwips - marginTwips * 2;

  const children: Array<Paragraph | Table> = [];

  // Document Title & Subtitle
  children.push(
    new Paragraph({
      heading: HeadingLevel.TITLE,
      spacing: { before: 0, after: 100 },
      children: [
        new TextRun({
          text: plan.title,
          bold: true,
          size: 40, // 20pt
          color: "0F172A",
          font: "Calibri",
        }),
      ],
    }),
    new Paragraph({
      spacing: { before: 0, after: 120 },
      children: [
        new TextRun({
          text: plan.subtitle,
          size: 20, // 10pt
          color: "475569",
          font: "Calibri",
        }),
      ],
    })
  );

  const safeSrc = isSafeHttpUrl(plan.sourceUrl);
  if (safeSrc) {
    children.push(
      new Paragraph({
        spacing: { before: 0, after: 200 },
        children: [
          new TextRun({
            text: "Source URL: ",
            bold: true,
            size: 19,
            color: "475569",
            font: "Calibri",
          }),
          new ExternalHyperlink({
            link: safeSrc,
            children: [
              new TextRun({
                text: safeSrc,
                color: "1D4ED8",
                underline: {},
                size: 19,
                font: "Calibri",
              }),
            ],
          }),
        ],
      })
    );
  }

  for (const sec of plan.sections) {
    children.push(
      new Paragraph({
        heading: sec.level === 1 ? HeadingLevel.HEADING_1 : HeadingLevel.HEADING_2,
        pageBreakBefore: Boolean(sec.pageBreakBefore),
        keepNext: true,
        spacing: { before: 260, after: 120 },
        children: [
          new TextRun({
            text: sec.heading,
            bold: true,
            size: sec.level === 1 ? 28 : 24,
            color: sec.level === 1 ? "0F172A" : "1E293B",
            font: "Calibri",
          }),
        ],
      })
    );

    if (sec.keyValues && sec.keyValues.length > 0) {
      const kvColW = Math.floor(printableWidthTwips / 2);
      children.push(
        new Table({
          width: { size: printableWidthTwips, type: WidthType.DXA },
          columnWidths: [Math.round(kvColW * 0.65), printableWidthTwips - Math.round(kvColW * 0.65)],
          layout: TableLayoutType.FIXED,
          rows: sec.keyValues.map(
            (kv, idx) =>
              new TableRow({
                cantSplit: true,
                children: [
                  new TableCell({
                    width: { size: Math.round(kvColW * 0.65), type: WidthType.DXA },
                    shading: {
                      fill: idx % 2 === 0 ? "F1F5F9" : "F8FAFC",
                      type: ShadingType.CLEAR,
                      color: "auto",
                    },
                    borders: THIN_CELL_BORDERS,
                    margins: { top: 70, bottom: 70, left: 120, right: 120 },
                    children: [
                      new Paragraph({
                        children: [
                          new TextRun({
                            text: kv.label,
                            bold: true,
                            size: 19,
                            color: "334155",
                            font: "Calibri",
                          }),
                        ],
                      }),
                    ],
                  }),
                  new TableCell({
                    width: {
                      size: printableWidthTwips - Math.round(kvColW * 0.65),
                      type: WidthType.DXA,
                    },
                    shading: { fill: "FFFFFF", type: ShadingType.CLEAR, color: "auto" },
                    borders: THIN_CELL_BORDERS,
                    margins: { top: 70, bottom: 70, left: 120, right: 120 },
                    children: [
                      new Paragraph({
                        children: [
                          new TextRun({
                            text: kv.value,
                            size: 19,
                            color: "0F172A",
                            font: "Calibri",
                          }),
                        ],
                      }),
                    ],
                  }),
                ],
              })
          ),
        }),
        new Paragraph({ spacing: { before: 0, after: 140 } })
      );
    }

    if (sec.paragraphs && sec.paragraphs.length > 0) {
      for (const para of sec.paragraphs) {
        children.push(
          new Paragraph({
            spacing: { before: 0, after: 140, line: 276 },
            children: [
              new TextRun({
                text: para,
                size: 21, // 10.5pt
                color: "1E293B",
                font: "Calibri",
              }),
            ],
          })
        );
      }
    }

    if (sec.bullets && sec.bullets.length > 0) {
      for (const b of sec.bullets) {
        children.push(
          new Paragraph({
            bullet: { level: 0 },
            spacing: { before: 0, after: 80, line: 264 },
            children: [
              new TextRun({
                text: b,
                size: 20,
                color: "334155",
                font: "Calibri",
              }),
            ],
          })
        );
      }
    }

    if (sec.table) {
      children.push(buildWordTable(sec.table, printableWidthTwips));
      children.push(new Paragraph({ spacing: { before: 0, after: 160 } }));
    }
  }

  const doc = new Document({
    creator: "Z-Operator",
    title: plan.title,
    description: plan.taskInstruction.slice(0, 250),
    styles: {
      default: {
        document: {
          run: {
            font: "Calibri",
            size: 21,
            color: "0F172A",
          },
          paragraph: {
            spacing: { line: 276, after: 120 },
          },
        },
      },
      paragraphStyles: [
        {
          id: "Title",
          name: "Title",
          basedOn: "Normal",
          next: "Normal",
          run: { font: "Calibri", size: 40, bold: true, color: "0F172A" },
          paragraph: { spacing: { after: 120 } },
        },
        {
          id: "Heading1",
          name: "Heading 1",
          basedOn: "Normal",
          next: "Normal",
          quickFormat: true,
          run: { font: "Calibri", size: 28, bold: true, color: "0F172A" },
          paragraph: { spacing: { before: 260, after: 120 }, outlineLevel: 0 },
        },
        {
          id: "Heading2",
          name: "Heading 2",
          basedOn: "Normal",
          next: "Normal",
          quickFormat: true,
          run: { font: "Calibri", size: 24, bold: true, color: "1E293B" },
          paragraph: { spacing: { before: 200, after: 100 }, outlineLevel: 1 },
        },
      ],
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: pageWidthTwips,
              height: pageHeightTwips,
              orientation: useLandscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT,
            },
            margin: {
              top: marginTwips,
              right: marginTwips,
              bottom: marginTwips,
              left: marginTwips,
            },
          },
        },
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({
                    text: plan.title,
                    size: 16,
                    color: "94A3B8",
                    font: "Calibri",
                  }),
                ],
              }),
            ],
          }),
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({
                    text: "Z-Operator  •  Page ",
                    size: 17,
                    color: "64748B",
                    font: "Calibri",
                  }),
                  new TextRun({
                    children: [PageNumber.CURRENT],
                    size: 17,
                    color: "64748B",
                    font: "Calibri",
                  }),
                  new TextRun({
                    text: " of ",
                    size: 17,
                    color: "64748B",
                    font: "Calibri",
                  }),
                  new TextRun({
                    children: [PageNumber.TOTAL_PAGES],
                    size: 17,
                    color: "64748B",
                    font: "Calibri",
                  }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });

  return Buffer.from(await Packer.toBuffer(doc));
}
