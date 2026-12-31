import {
  isPlaceholderValue,
  normalizeCurrencyCode,
  parsePriceParts,
  unwrapAndNormalizeUrl,
} from "./researchUtils.ts";
import type { ReportFormat, TaskRecord, TaskReport } from "./types.ts";

export type SemanticColumnType =
  | "text"
  | "number"
  | "currency"
  | "percent"
  | "rating"
  | "date"
  | "url"
  | "status"
  | "email"
  | "phone";

export interface StructuredColumnSpec {
  key: string;
  header: string;
  type: SemanticColumnType;
  currencyCode?: string;
  widthHint: number;
  align: "left" | "right" | "center";
  explicitlyRequested: boolean;
}

export interface StructuredDataset {
  name: string;
  columns: StructuredColumnSpec[];
  rows: Array<Record<string, unknown>>;
  rawRowCount: number;
  droppedColumns: string[];
}

export interface DocumentSection {
  heading: string;
  level: 1 | 2;
  paragraphs?: string[];
  bullets?: string[];
  keyValues?: Array<{ label: string; value: string }>;
  table?: StructuredDataset;
  pageBreakBefore?: boolean;
}

export interface DocumentPlan {
  title: string;
  subtitle: string;
  generatedAtIso: string;
  sourceUrl: string | null;
  taskInstruction: string;
  layoutKind: "tabular" | "executive_report" | "comparison" | "hybrid";
  executiveSummary: string | null;
  highlights: Array<{ label: string; value: string }>;
  datasets: StructuredDataset[];
  sections: DocumentSection[];
  limitations: string[];
  includeAuditSummary: boolean;
}

export const ALL_REPORT_FORMATS: ReadonlyArray<ReportFormat> = [
  "csv",
  "xlsx",
  "json",
  "pdf",
  "docx",
];

export function isValidReportFormat(val: unknown): val is ReportFormat {
  return (
    val === "csv" ||
    val === "xlsx" ||
    val === "json" ||
    val === "pdf" ||
    val === "docx"
  );
}

/**
 * Parses natural-language instructions (and optional additional instructions / explicit format overrides)
 * into the exact deduplicated list of formats the user asked for.
 * Falls back to ["csv", "xlsx", "json"] when no specific format is mentioned.
 */
export function detectRequestedFormats(options: {
  instruction?: string | null;
  additionalInstructions?: Array<{ text?: string | null }> | string[];
  explicitFormats?: unknown;
  fallbackFormats?: ReportFormat[];
}): ReportFormat[] {
  if (Array.isArray(options.explicitFormats) && options.explicitFormats.length > 0) {
    const valid = Array.from(
      new Set(
        options.explicitFormats
          .map((f) => String(f || "").trim().toLowerCase())
          .filter(isValidReportFormat)
      )
    );
    if (valid.length > 0) return valid;
  }

  const parts: string[] = [];
  if (options.instruction) parts.push(String(options.instruction));
  if (Array.isArray(options.additionalInstructions)) {
    for (const item of options.additionalInstructions) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item === "object" && typeof item.text === "string") {
        parts.push(item.text);
      }
    }
  }
  const combined = parts.join("\n").trim();
  if (!combined) {
    return options.fallbackFormats ?? ["csv", "xlsx", "json"];
  }

  const detected: ReportFormat[] = [];

  const wantsExcel = /\b(excel|xlsx|workbook|spreadsheet|excel\s+sheet|excel\s+file|excel\s+report)\b/i.test(
    combined
  );
  const wantsDocx = /\b(docx|word\s+(?:doc|document|documents|file|files|version|versions|report|reports|format|export)|ms\s+word|(?:in|to|as|into|both|and)\s+word\b)\b/i.test(
    combined
  );
  const wantsPdf =
    /(?:prepare|create|generate|save|export|make|format|produce|write|compile|build|give\s+me|output|convert|both|versions?)\b[^.!?\n]{0,80}\bpdf\b/i.test(
      combined
    ) ||
    /\bpdf\s+(?:report|reports|version|versions|document|documents|file|files|export|summary|format)\b/i.test(
      combined
    ) ||
    /\b(?:in|to|as|into)\s+pdf\b/i.test(combined) ||
    /\b(?:word|docx|excel|xlsx|csv|json)\s*(?:,|and|&|\/)\s*pdf\b/i.test(combined) ||
    /\bpdf\s*(?:,|and|&|\/)\s*(?:word|docx|excel|xlsx|csv|json)\b/i.test(combined);
  const wantsCsv = /\bcsv\b/i.test(combined);
  const wantsJson = /\bjson\b/i.test(combined);

  if (wantsExcel) detected.push("xlsx");
  if (wantsPdf) detected.push("pdf");
  if (wantsDocx) detected.push("docx");
  if (wantsCsv) detected.push("csv");
  if (wantsJson) detected.push("json");

  if (detected.length > 0) {
    return Array.from(new Set(detected));
  }

  return options.fallbackFormats ?? ["csv", "xlsx", "json"];
}

const KNOWN_HEADER_LABELS: Record<string, string> = {
  name: "Name",
  title: "Title",
  product_name: "Product Name",
  customer_name: "Customer Name",
  client_name: "Client Name",
  edition: "Edition / Variant",
  platform: "Platform",
  category: "Category",
  brand: "Brand",
  company: "Company",
  role: "Role / Title",
  job_title: "Job Title",
  department: "Department",
  email: "Email",
  phone: "Phone",
  enquiry: "Enquiry",
  inquiry: "Enquiry",
  message: "Message",
  subject: "Subject",
  current_price: "Price",
  price: "Price",
  currency: "Currency",
  original_price: "Original Price",
  mrp: "MRP",
  discount: "Discount",
  salary: "Salary / Compensation",
  location: "Location",
  availability: "Availability",
  status: "Status",
  rating: "Rating",
  review_count: "Reviews",
  reviews: "Reviews",
  date: "Date",
  timestamp: "Timestamp",
  posted_at: "Posted Date",
  description: "Description",
  summary: "Summary",
  specifications: "Specifications",
  finding: "Finding",
  findings: "Findings",
  notes: "Notes",
  product_url: "Product URL",
  direct_url: "Direct URL",
  source_url: "Source URL",
  url: "URL",
  verification_status: "Verification Status",
  missing_fields_reason: "Missing / Notes",
  missing_fields: "Missing Fields",
  evidence_snippet: "Evidence",
  collected_at: "Collected At (UTC)",
};

const PROVENANCE_OR_INTERNAL_KEYS = new Set([
  "source_url",
  "collected_at",
  "verification_status",
  "missing_fields",
  "missing_fields_reason",
  "evidence_snippet",
  "explicitly_unavailable",
  "dataset",
  "section",
]);

const FIELD_SYNONYM_MAP: Record<string, string[]> = {
  name: ["name", "names", "title", "titles", "product", "product_name", "item", "item_name", "customer_name"],
  current_price: ["price", "prices", "current_price", "cost", "costs", "amount", "rate", "fee"],
  original_price: ["original_price", "mrp", "list_price", "regular_price", "retail_price"],
  currency: ["currency", "currencies"],
  discount: ["discount", "discounts", "offer", "savings"],
  rating: ["rating", "ratings", "stars", "score", "scores"],
  review_count: ["review", "reviews", "review_count", "ratings_count", "num_reviews"],
  availability: ["availability", "stock", "in_stock", "stock_status"],
  edition: ["edition", "editions", "variant", "variants", "version", "model"],
  platform: ["platform", "platforms", "console", "system"],
  description: ["description", "descriptions", "details", "summary", "overview", "bio"],
  specifications: ["spec", "specs", "specifications", "features"],
  product_url: ["url", "urls", "link", "links", "product_url", "direct_url", "href"],
  source_url: ["source_url", "source", "source_link"],
  email: ["email", "emails", "e_mail", "contact_email"],
  phone: ["phone", "phones", "phone_number", "mobile", "telephone", "contact_number"],
  enquiry: ["enquiry", "enquiries", "inquiry", "inquiries", "message", "messages", "comment", "comments"],
  status: ["status", "statuses", "state", "stage"],
  date: ["date", "dates", "timestamp", "timestamps", "created_at", "posted_at", "time"],
  company: ["company", "companies", "organization", "employer", "brand", "vendor", "seller"],
  location: ["location", "locations", "city", "address", "region", "country"],
  salary: ["salary", "salaries", "compensation", "pay", "ctc"],
};

export function normalizeFieldKey(key: string): string {
  return String(key || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function formatHumanHeader(key: string): string {
  const norm = normalizeFieldKey(key);
  if (KNOWN_HEADER_LABELS[norm]) return KNOWN_HEADER_LABELS[norm];
  if (KNOWN_HEADER_LABELS[key]) return KNOWN_HEADER_LABELS[key];
  const cleaned = String(key || "")
    .replace(/^_+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Field";
  return cleaned.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function collapseWhitespace(val: string): string {
  return val
    .replace(/\r\n/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function isSafeHttpUrl(val: unknown): string | null {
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

/**
 * Unpacks nested custom_fields / fields / attributes / details objects into flat keys
 * so dynamic non-e-commerce records surface all meaningful columns cleanly.
 */
export function flattenDynamicRecord(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;

  for (const [k, v] of Object.entries(raw)) {
    if (k === "fields" || k === "custom_fields" || k === "attributes" || k === "details") {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [nk, nv] of Object.entries(v as Record<string, unknown>)) {
          if (nk && !(nk in out) && nv !== undefined) {
            out[nk] = nv;
          }
        }
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

function inferRequestedColumnHints(
  instruction: string,
  explicitFields: string[] = []
): Set<string> {
  const hints = new Set<string>();
  for (const f of explicitFields) {
    const norm = normalizeFieldKey(f);
    if (norm) hints.add(norm);
  }

  const lower = String(instruction || "").toLowerCase();
  for (const [canonical, synonyms] of Object.entries(FIELD_SYNONYM_MAP)) {
    for (const syn of synonyms) {
      const re = new RegExp(`\\b${syn.replace(/_/g, "[_\\s-]?")}\\b`, "i");
      if (re.test(lower)) {
        hints.add(canonical);
        for (const s of synonyms) hints.add(s);
      }
    }
  }
  return hints;
}

function isExplicitlyRequestedKey(key: string, requestedSet: Set<string>): boolean {
  const norm = normalizeFieldKey(key);
  if (requestedSet.has(norm)) return true;
  for (const [canonical, synonyms] of Object.entries(FIELD_SYNONYM_MAP)) {
    if (synonyms.includes(norm) || canonical === norm) {
      if (requestedSet.has(canonical)) return true;
      for (const s of synonyms) {
        if (requestedSet.has(s)) return true;
      }
    }
  }
  return false;
}

function normalizeCellScalar(key: string, rawVal: unknown): unknown {
  if (rawVal === null || rawVal === undefined) return "";
  if (typeof rawVal === "boolean") return rawVal ? "Yes" : "No";
  if (typeof rawVal === "number") return Number.isFinite(rawVal) ? rawVal : "";

  if (Array.isArray(rawVal)) {
    const joined = rawVal
      .map((v) => (v && typeof v === "object" ? JSON.stringify(v) : String(v ?? "").trim()))
      .filter((s) => s && !isPlaceholderValue(s))
      .join(", ");
    return collapseWhitespace(joined);
  }

  if (typeof rawVal === "object") {
    try {
      return collapseWhitespace(JSON.stringify(rawVal));
    } catch {
      return "";
    }
  }

  const text = collapseWhitespace(String(rawVal));
  if (!text || isPlaceholderValue(text)) return "";

  const normKey = normalizeFieldKey(key);
  if (normKey === "currency") {
    return normalizeCurrencyCode(text);
  }
  if (normKey === "product_url" || normKey === "direct_url" || normKey === "source_url" || normKey === "url") {
    return unwrapAndNormalizeUrl(text);
  }
  // Parse pure numeric prices cleanly
  if (
    normKey === "current_price" ||
    normKey === "price" ||
    normKey === "original_price" ||
    normKey === "mrp"
  ) {
    const parsed = parsePriceParts(text);
    if (parsed.numeric !== null && /^[\s₹$€£¥,.\dA-Za-z-]+$/.test(text) && text.length < 32) {
      return parsed.numeric;
    }
  }
  // Pure numeric integer/decimal column
  if (
    (normKey === "review_count" || normKey === "reviews" || normKey === "quantity" || normKey === "count") &&
    /^[\d,]+$/.test(text)
  ) {
    const n = Number(text.replace(/,/g, ""));
    if (Number.isFinite(n)) return n;
  }
  if (normKey === "rating" && /^\d+(?:\.\d{1,2})?(?:\s*\/\s*5)?$/.test(text)) {
    const n = Number(text.split("/")[0].trim());
    if (Number.isFinite(n)) return n;
  }

  return text;
}

function detectColumnType(
  key: string,
  values: unknown[],
  allRows: Array<Record<string, unknown>>
): { type: SemanticColumnType; currencyCode?: string; align: "left" | "right" | "center" } {
  const norm = normalizeFieldKey(key);
  const nonEmpty = values.filter((v) => v !== "" && v !== null && v !== undefined);

  if (/^(product_url|direct_url|source_url|url|link|website|href)$/.test(norm) || /(^|_)(url|link)$/.test(norm)) {
    return { type: "url", align: "left" };
  }
  if (norm === "email" || /email/.test(norm)) {
    return { type: "email", align: "left" };
  }
  if (norm === "phone" || /phone|mobile|tel/.test(norm)) {
    return { type: "phone", align: "left" };
  }
  if (norm === "verification_status" || norm === "status" || norm === "availability" || /_status$/.test(norm)) {
    return { type: "status", align: "center" };
  }
  if (norm === "rating" || /rating|stars/.test(norm)) {
    return { type: "rating", align: "right" };
  }
  if (norm === "discount" || /percent|pct|margin|rate$/.test(norm)) {
    if (nonEmpty.some((v) => typeof v === "string" && v.includes("%"))) {
      return { type: "percent", align: "right" };
    }
  }
  if (
    norm === "current_price" ||
    norm === "price" ||
    norm === "original_price" ||
    norm === "mrp" ||
    norm === "salary" ||
    norm === "amount" ||
    norm === "total" ||
    /(^|_)(price|cost|amount|revenue|salary|fee|budget)$/.test(norm)
  ) {
    const currencies = new Set<string>();
    for (const r of allRows) {
      if (r.currency && String(r.currency).trim()) {
        currencies.add(normalizeCurrencyCode(r.currency));
      }
    }
    const currencyCode = currencies.size === 1 ? Array.from(currencies)[0] : undefined;
    if (nonEmpty.length === 0 || nonEmpty.every((v) => typeof v === "number")) {
      return { type: "currency", currencyCode, align: "right" };
    }
    return { type: "text", align: "left" };
  }
  if (norm === "date" || norm === "timestamp" || norm === "posted_at" || norm === "created_at" || norm === "collected_at" || /_at$|_date$/.test(norm)) {
    return { type: "date", align: "left" };
  }
  if (nonEmpty.length > 0 && nonEmpty.every((v) => typeof v === "number")) {
    return { type: "number", align: "right" };
  }
  if (
    nonEmpty.length >= 2 &&
    nonEmpty.every((v) => /^https?:\/\//i.test(String(v)))
  ) {
    return { type: "url", align: "left" };
  }
  if (
    nonEmpty.length >= 2 &&
    nonEmpty.every((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v)))
  ) {
    return { type: "email", align: "left" };
  }
  return { type: "text", align: "left" };
}

function getColumnPriorityScore(
  key: string,
  requestedSet: Set<string>,
  explicitFieldsSet: Set<string>
): number {
  const norm = normalizeFieldKey(key);
  let score = 50;
  if (isExplicitlyRequestedKey(key, explicitFieldsSet)) {
    score -= 40;
  } else if (isExplicitlyRequestedKey(key, requestedSet)) {
    score -= 10;
  }
  if (/^(name|title|customer_name|client_name|product_name|job_title|subject)$/.test(norm)) score -= 32;
  if (/^(edition|platform|email|phone|role|category|brand|company)$/.test(norm)) score -= 18;
  if (/^(current_price|price|salary|amount)$/.test(norm)) score -= 15;
  if (/^(currency|original_price|discount|rating|review_count|availability|status)$/.test(norm)) score -= 12;
  if (/^(enquiry|inquiry|message|description|specifications|summary|finding|location|date|timestamp)$/.test(norm)) score -= 8;
  if (/^(product_url|direct_url|url)$/.test(norm)) score += 5;
  if (PROVENANCE_OR_INTERNAL_KEYS.has(norm)) score += 45;
  return score;
}

export function structureAndNormalizeDataset(input: {
  datasetName?: string;
  records: Array<Record<string, unknown>>;
  instruction?: string | null;
  requestedFields?: string[];
  includeAuditColumns?: boolean;
}): StructuredDataset {
  const rawRecords = Array.isArray(input.records) ? input.records : [];
  const explicitFieldsSet = inferRequestedColumnHints("", input.requestedFields || []);
  const requestedSet = inferRequestedColumnHints(
    input.instruction || "",
    input.requestedFields || []
  );

  // 1. Flatten & normalize individual records while discovering all non-internal keys
  const flattened = rawRecords
    .filter((r) => r && typeof r === "object" && !Array.isArray(r))
    .map((r) => flattenDynamicRecord(r));

  const normalizedRows: Array<Record<string, unknown>> = flattened.map((row) => {
    const out: Record<string, unknown> = {};
    let extractedCurrency = "";

    for (const [key, rawVal] of Object.entries(row)) {
      if (!key || key.startsWith("_")) continue;
      // Normalize currency extraction if price carries symbol
      const normKey = normalizeFieldKey(key);
      if (
        (normKey === "current_price" || normKey === "price") &&
        typeof rawVal === "string" &&
        rawVal.trim()
      ) {
        const parsed = parsePriceParts(rawVal, row.currency ? String(row.currency) : null);
        if (parsed.numeric !== null) {
          out[key] = parsed.numeric;
          if (parsed.currency) extractedCurrency = parsed.currency;
          continue;
        }
      }
      out[key] = normalizeCellScalar(key, rawVal);
    }

    if (extractedCurrency && (!out.currency || String(out.currency).trim() === "")) {
      out.currency = extractedCurrency;
    }

    return out;
  });

  // 2. Discover candidate keys in appearance order
  const keyStats = new Map<
    string,
    { nonEmptyCount: number; distinctValues: Set<string>; maxLen: number }
  >();

  for (const row of normalizedRows) {
    for (const [k, v] of Object.entries(row)) {
      if (k.startsWith("_")) continue;
      let stat = keyStats.get(k);
      if (!stat) {
        stat = { nonEmptyCount: 0, distinctValues: new Set(), maxLen: 0 };
        keyStats.set(k, stat);
      }
      const str = v === null || v === undefined ? "" : String(v).trim();
      if (str !== "") {
        stat.nonEmptyCount++;
        stat.distinctValues.add(str);
        const longestLine = str.split("\n").reduce((m, l) => Math.max(m, l.length), 0);
        if (longestLine > stat.maxLen) stat.maxLen = longestLine;
      }
    }
  }

  // Ensure explicitly requested fields exist even if all records lacked them
  for (const reqField of input.requestedFields || []) {
    const cleanReq = String(reqField || "").trim();
    if (!cleanReq) continue;
    const normReq = normalizeFieldKey(cleanReq);
    const alreadyExists = Array.from(keyStats.keys()).some(
      (k) => normalizeFieldKey(k) === normReq
    );
    if (!alreadyExists) {
      keyStats.set(normReq, { nonEmptyCount: 0, distinctValues: new Set(), maxLen: 0 });
      for (const row of normalizedRows) {
        if (!(normReq in row)) row[normReq] = "";
      }
    }
  }

  // 3. Filter out completely empty, redundant, or noisy internal columns
  const droppedColumns: string[] = [];
  const selectedKeys: string[] = [];

  for (const [key, stat] of keyStats.entries()) {
    const norm = normalizeFieldKey(key);
    const explicitlyRequested = isExplicitlyRequestedKey(key, requestedSet);

    if (norm === "explicitly_unavailable" || norm === "dataset" || norm === "section") {
      droppedColumns.push(key);
      continue;
    }

    // Drop completely empty columns unless the user specifically asked for that field
    if (stat.nonEmptyCount === 0 && !explicitlyRequested) {
      droppedColumns.push(key);
      continue;
    }

    if (!input.includeAuditColumns && !explicitlyRequested) {
      // Never clutter spreadsheets with empty/uniform provenance boilerplate
      if (norm === "collected_at" || norm === "missing_fields" || norm === "evidence_snippet") {
        droppedColumns.push(key);
        continue;
      }
      if (norm === "missing_fields_reason" && stat.nonEmptyCount === 0) {
        droppedColumns.push(key);
        continue;
      }
      if (norm === "verification_status") {
        const vals = Array.from(stat.distinctValues).map((v) => v.toLowerCase());
        const hasWarnings = vals.some((v) => v !== "verified");
        if (!hasWarnings) {
          droppedColumns.push(key);
          continue;
        }
      }
      if (norm === "source_url") {
        // Keep source_url only if another URL column isn't already present OR if URLs differ across rows
        const hasProductUrl = keyStats.has("product_url") && (keyStats.get("product_url")?.nonEmptyCount || 0) > 0;
        const singleSharedUrl = stat.distinctValues.size <= 1;
        if (hasProductUrl || (singleSharedUrl && normalizedRows.length > 1)) {
          droppedColumns.push(key);
          continue;
        }
      }
    }

    // Deduplicate alias columns when e.g. both "price" and "current_price" exist and one is empty
    if (norm === "price" && keyStats.has("current_price") && (keyStats.get("current_price")?.nonEmptyCount || 0) > 0) {
      droppedColumns.push(key);
      continue;
    }
    if (norm === "direct_url" && keyStats.has("product_url") && (keyStats.get("product_url")?.nonEmptyCount || 0) > 0) {
      droppedColumns.push(key);
      continue;
    }

    selectedKeys.push(key);
  }

  // 4. Order columns naturally by requested relevance & semantic priority
  const originalOrder = new Map(selectedKeys.map((k, idx) => [k, idx]));
  selectedKeys.sort((a, b) => {
    const sa = getColumnPriorityScore(a, requestedSet, explicitFieldsSet);
    const sb = getColumnPriorityScore(b, requestedSet, explicitFieldsSet);
    if (sa !== sb) return sa - sb;
    return (originalOrder.get(a) ?? 0) - (originalOrder.get(b) ?? 0);
  });

  // 5. Build column specs with disambiguated headers and semantic types
  const usedHeaders = new Map<string, number>();
  const columns: StructuredColumnSpec[] = selectedKeys.map((key) => {
    let header = formatHumanHeader(key);
    const seenCount = usedHeaders.get(header.toLowerCase()) ?? 0;
    usedHeaders.set(header.toLowerCase(), seenCount + 1);
    if (seenCount > 0) {
      header = `${header} (${seenCount + 1})`;
    }

    const colValues = normalizedRows.map((r) => r[key]);
    const typeInfo = detectColumnType(key, colValues, normalizedRows);
    const stat = keyStats.get(key);
    const longestCell = stat?.maxLen ?? 0;
    const rawWidth = Math.max(header.length + 3, Math.min(longestCell + 3, typeInfo.type === "url" ? 56 : 46));
    const minW = typeInfo.type === "currency" || typeInfo.type === "rating" || typeInfo.type === "status" ? 12 : 14;

    return {
      key,
      header,
      type: typeInfo.type,
      currencyCode: typeInfo.currencyCode,
      widthHint: Math.max(rawWidth, minW),
      align: typeInfo.align,
      explicitlyRequested: isExplicitlyRequestedKey(key, requestedSet),
    };
  });

  return {
    name: input.datasetName || "Extracted Data",
    columns,
    rows: normalizedRows,
    rawRowCount: rawRecords.length,
    droppedColumns,
  };
}

function inferDatasetTitle(task: TaskRecord, records: Array<Record<string, unknown>>): string {
  const short = (task.short_title || "").trim();
  if (short && short.length >= 4 && short.length <= 30) {
    return short;
  }
  const inst = (task.instruction || "").toLowerCase();
  if (/enquir|inquir|crm|lead|customer/.test(inst)) return "Customer Enquiries";
  if (/job|career|hiring|vacancy|salary/.test(inst)) return "Job Listings";
  if (/product|price|game|console|laptop|phone|compare|shopping/.test(inst)) return "Product Data";
  if (/research|article|paper|finding|report|summary/.test(inst)) return "Research Findings";
  if (records.length > 0 && ("email" in records[0] || "Enquiry" in records[0])) {
    return "Contact Records";
  }
  return "Extracted Data";
}

function inferDocumentTitle(task: TaskRecord): string {
  const short = (task.short_title || "").trim();
  if (short && short.length >= 4) return short;
  const raw = collapseWhitespace(task.objective || task.instruction || "Z-Operator Report");
  if (raw.length <= 72) return raw;
  return `${raw.slice(0, 69)}...`;
}

/**
 * Builds an intelligent, content-adaptive DocumentPlan used consistently across
 * Excel, PDF, Word, CSV, and JSON generation.
 */
export function buildDocumentPlan(
  task: TaskRecord,
  records: Array<Record<string, unknown>>,
  options?: {
    generatedAtIso?: string;
    taskReport?: TaskReport | null;
    includeAuditSummary?: boolean;
  }
): DocumentPlan {
  const generatedAtIso = options?.generatedAtIso || new Date().toISOString();
  const sourceUrl = task.target_url || task.current_url || null;
  const title = inferDocumentTitle(task);

  // Check if records contain explicit logical dataset grouping (`_dataset` or `dataset`)
  const groups = new Map<string, Array<Record<string, unknown>>>();
  let hasExplicitGroups = false;
  for (const r of records) {
    if (!r || typeof r !== "object") continue;
    const rawGroup = r._dataset ?? r.dataset;
    const groupName = typeof rawGroup === "string" && rawGroup.trim() ? rawGroup.trim() : "";
    if (groupName) hasExplicitGroups = true;
    const key = groupName || "__default__";
    const list = groups.get(key) || [];
    list.push(r);
    groups.set(key, list);
  }

  const datasets: StructuredDataset[] = [];
  if (hasExplicitGroups && groups.size > 1 && groups.size <= 6) {
    const defaultLabel = inferDatasetTitle(task, records);
    for (const [groupName, groupRows] of groups.entries()) {
      datasets.push(
        structureAndNormalizeDataset({
          datasetName: groupName === "__default__" ? defaultLabel : groupName,
          records: groupRows,
          instruction: task.instruction,
          requestedFields: task.requested_fields,
          includeAuditColumns: options?.includeAuditSummary,
        })
      );
    }
  } else {
    datasets.push(
      structureAndNormalizeDataset({
        datasetName: inferDatasetTitle(task, records),
        records,
        instruction: task.instruction,
        requestedFields: task.requested_fields,
        includeAuditColumns: options?.includeAuditSummary,
      })
    );
  }

  const primaryDataset = datasets[0];
  const avgTextLen =
    primaryDataset && primaryDataset.rows.length > 0 && primaryDataset.columns.length > 0
      ? primaryDataset.rows.reduce((sum, r) => {
          const rowChars = primaryDataset.columns.reduce(
            (s, c) => s + String(r[c.key] ?? "").length,
            0
          );
          return sum + rowChars;
        }, 0) / primaryDataset.rows.length
      : 0;

  const isProseHeavy =
    records.length <= 4 &&
    (avgTextLen > 240 ||
      primaryDataset.columns.some((c) =>
        /content|body|article|summary|finding|explanation|overview/i.test(c.key)
      ));

  const isComparison =
    /compare|comparison|versus|\bvs\b|difference|benchmark/i.test(task.instruction || "") &&
    records.length >= 2;

  const executiveSummary =
    options?.taskReport?.summary?.trim() ||
    task.verification?.summary?.trim() ||
    task.objective?.trim() ||
    null;

  const layoutKind: DocumentPlan["layoutKind"] = isProseHeavy
    ? records.length > 1
      ? "hybrid"
      : "executive_report"
    : isComparison
      ? "comparison"
      : datasets.length > 1 || Boolean(executiveSummary)
        ? "hybrid"
        : "tabular";

  const highlights: Array<{ label: string; value: string }> = [
    { label: "Records", value: String(records.length) },
  ];
  if (sourceUrl) {
    try {
      highlights.push({ label: "Source Host", value: new URL(sourceUrl).hostname.replace(/^www\./, "") });
    } catch {
      highlights.push({ label: "Source", value: sourceUrl.slice(0, 48) });
    }
  }
  const priceCol = primaryDataset.columns.find((c) => c.type === "currency");
  if (priceCol) {
    const nums = primaryDataset.rows
      .map((r) => r[priceCol.key])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (nums.length > 0) {
      const minP = Math.min(...nums);
      const maxP = Math.max(...nums);
      const cur = priceCol.currencyCode ? `${priceCol.currencyCode} ` : "";
      highlights.push({
        label: "Price Range",
        value: minP === maxP ? `${cur}${minP.toLocaleString("en-US")}` : `${cur}${minP.toLocaleString("en-US")} – ${cur}${maxP.toLocaleString("en-US")}`,
      });
    }
  }
  const ratingCol = primaryDataset.columns.find((c) => c.type === "rating");
  if (ratingCol) {
    const ratings = primaryDataset.rows
      .map((r) => Number(r[ratingCol.key]))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (ratings.length > 0) {
      const avg = ratings.reduce((a, b) => a + b, 0) / ratings.length;
      highlights.push({ label: "Avg Rating", value: `${avg.toFixed(1)} / 5` });
    }
  }

  const sections: DocumentSection[] = [];

  if (executiveSummary) {
    sections.push({
      heading: "Executive Summary",
      level: 1,
      paragraphs: [executiveSummary],
      keyValues: highlights.length > 0 ? highlights : undefined,
    });
  }

  if (isProseHeavy && primaryDataset.rows.length > 0) {
    // Render long narrative items as well-structured document sections instead of cramming giant paragraphs into narrow table cells
    for (let i = 0; i < primaryDataset.rows.length; i++) {
      const row = primaryDataset.rows[i];
      const itemHeading = String(
        row.name || row.title || row.heading || row.topic || `Section ${i + 1}`
      ).trim();
      const paragraphs: string[] = [];
      const keyValues: Array<{ label: string; value: string }> = [];

      for (const col of primaryDataset.columns) {
        if (col.key === "name" || col.key === "title" || col.key === "heading" || col.key === "topic") {
          continue;
        }
        const val = row[col.key];
        if (val === "" || val === null || val === undefined) continue;
        const text = String(val).trim();
        if (!text) continue;
        if (text.length > 140 || /content|description|summary|finding|explanation|enquiry|message/i.test(col.key)) {
          paragraphs.push(`${col.header}: ${text}`);
        } else {
          keyValues.push({ label: col.header, value: text });
        }
      }

      sections.push({
        heading: itemHeading,
        level: 2,
        keyValues: keyValues.length > 0 ? keyValues : undefined,
        paragraphs: paragraphs.length > 0 ? paragraphs : undefined,
      });
    }
  } else {
    for (let idx = 0; idx < datasets.length; idx++) {
      const ds = datasets[idx];
      sections.push({
        heading: ds.name,
        level: 1,
        table: ds,
        pageBreakBefore: idx > 0 && datasets.length > 1,
      });
    }
  }

  const limitations: string[] = [];
  const taskLimitations = options?.taskReport?.research_summary?.limitations || [];
  for (const l of taskLimitations) {
    if (typeof l === "string" && l.trim() && !limitations.includes(l.trim())) {
      limitations.push(l.trim());
    }
  }
  if (records.length === 0) {
    limitations.push("No structured records matched or were extracted from the source.");
  }

  if (limitations.length > 0) {
    sections.push({
      heading: "Data Notes & Limitations",
      level: 1,
      bullets: limitations,
    });
  }

  const hasAuditActivity =
    Boolean(task.research_candidates && task.research_candidates.length > 0) ||
    Boolean(task.research_stats && (task.research_stats.pages_visited > 1 || task.research_stats.discovered > 0)) ||
    limitations.length > 0 ||
    datasets.length > 1;

  return {
    title,
    subtitle: `Generated on ${generatedAtIso.slice(0, 10)} • ${records.length} record${records.length === 1 ? "" : "s"}`,
    generatedAtIso,
    sourceUrl,
    taskInstruction: task.instruction || "",
    layoutKind,
    executiveSummary,
    highlights,
    datasets,
    sections,
    limitations,
    includeAuditSummary: options?.includeAuditSummary ?? hasAuditActivity,
  };
}
