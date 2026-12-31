import type { RecordVerificationStatus, ResearchMode } from "./types.ts";

const TRACKING_PARAM_NAMES = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "yclid",
  "igshid",
  "dib",
  "dib_tag",
  "qid",
  "sr",
  "crid",
  "sprefix",
  "keywords",
  "rnid",
  "pf_rd_r",
  "pf_rd_p",
  "pd_rd_r",
  "pd_rd_w",
  "pd_rd_wg",
  "content-id",
  "linkcode",
  "tag",
  "ref",
  "ref_",
  "th",
  "psc",
  "__mk_en_in",
  "__mk_en_us",
  "smid",
  "node",
]);

/**
 * Unwraps common search-engine redirect URLs (Google, Bing, DuckDuckGo, Yahoo)
 * and strips tracking-only parameters while preserving real product/page identifiers.
 */
export function unwrapAndNormalizeUrl(rawUrl: string, baseUrl?: string): string {
  const input = String(rawUrl || "").trim();
  if (!input || input === "about:blank") return "";
  let parsed: URL;
  try {
    parsed = baseUrl ? new URL(input, baseUrl) : new URL(input);
  } catch {
    return input;
  }

  const host = parsed.hostname.toLowerCase();

  // Google redirect wrapper: /url?q=... or /url?url=...
  if (host.includes("google.") && parsed.pathname === "/url") {
    const target = parsed.searchParams.get("q") || parsed.searchParams.get("url");
    if (target && /^https?:\/\//i.test(target)) {
      return unwrapAndNormalizeUrl(target);
    }
  }

  // DuckDuckGo redirect wrapper: /l/?uddg=...
  if (host.includes("duckduckgo.com") && parsed.pathname.startsWith("/l/")) {
    const target = parsed.searchParams.get("uddg");
    if (target && /^https?:\/\//i.test(target)) {
      return unwrapAndNormalizeUrl(target);
    }
  }

  // Bing redirect wrapper: /ck/a?u=a1...
  if (host.includes("bing.com") && parsed.pathname.startsWith("/ck/a")) {
    const rawU = parsed.searchParams.get("u");
    if (rawU && rawU.startsWith("a1")) {
      try {
        const decoded = Buffer.from(rawU.slice(2), "base64url").toString("utf-8");
        if (/^https?:\/\//i.test(decoded)) {
          return unwrapAndNormalizeUrl(decoded);
        }
      } catch {
        // Ignore malformed base64url
      }
    }
  }

  // Yahoo redirect wrapper: /RU=.../
  if (host.includes("search.yahoo.com") && parsed.pathname.includes("/RU=")) {
    const match = parsed.pathname.match(/\/RU=([^/]+)/);
    if (match?.[1]) {
      try {
        const decoded = decodeURIComponent(match[1]);
        if (/^https?:\/\//i.test(decoded)) {
          return unwrapAndNormalizeUrl(decoded);
        }
      } catch {
        // Ignore malformed URI component
      }
    }
  }

  // Strip Amazon /ref=... path suffix cleanly (preserves /dp/ASIN or /gp/product/ASIN)
  if (host.includes("amazon.")) {
    const dpMatch = parsed.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
    if (dpMatch?.[1]) {
      return `${parsed.protocol}//${parsed.host}/dp/${dpMatch[1].toUpperCase()}`;
    }
  }

  // Strip tracking params generically
  const keysToDelete: string[] = [];
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_PARAM_NAMES.has(lower)) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    parsed.searchParams.delete(key);
  }

  parsed.hash = "";
  return parsed.toString();
}

export function isSearchResultsUrl(rawUrl: string): boolean {
  const input = String(rawUrl || "").trim();
  if (!input) return false;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  const sp = parsed.searchParams;

  // Major search engines
  if (
    host.includes("google.") &&
    (path === "/search" || path === "/url" || sp.has("q"))
  ) {
    return true;
  }
  if (
    host.includes("duckduckgo.com") &&
    (path === "/" && sp.has("q") || path.startsWith("/html") || path.startsWith("/l/"))
  ) {
    return true;
  }
  if (host.includes("bing.com") && (path.startsWith("/search") || path.startsWith("/ck/a"))) {
    return true;
  }
  if (host.includes("search.yahoo.com") || host.includes("search.brave.com")) {
    return true;
  }

  // Site-level search pages
  if (
    /^\/(s|search|search-results|catalogsearch\/result)(\/|$)/.test(path) &&
    (sp.has("q") || sp.has("k") || sp.has("query") || sp.has("keyword") || sp.has("search"))
  ) {
    return true;
  }
  if (path.startsWith("/search") && path.length <= 20) return true;
  return false;
}

export function getUrlHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function classifyPageType(
  url: string,
  title: string,
  visibleText: string,
  repeatedCount: number,
  hasStructuredProduct: boolean,
  blockedReason: string | null
): "search_results" | "listing" | "detail" | "homepage" | "blocked" | "unknown" {
  if (blockedReason) return "blocked";
  if (isSearchResultsUrl(url)) return "search_results";
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/+$/, "");
    if (!path || path === "/") {
      return repeatedCount >= 8 ? "listing" : "homepage";
    }
    if (hasStructuredProduct) return "detail";
    if (/\/(dp|gp\/product|pn|p|product|products|item|buy)\//i.test(path)) {
      return "detail";
    }
    if (repeatedCount >= 6) return "listing";
    if (title || visibleText.length > 200) return "detail";
  } catch {
    // Fall through
  }
  return "unknown";
}

export function detectAccessBlockedPage(obs: {
  url: string;
  title: string;
  visibleText: string;
}): string | null {
  const titleLower = (obs.title || "").toLowerCase();
  const topText = (obs.visibleText || "").slice(0, 1200).toLowerCase();
  const combined = `${titleLower} ${topText}`;

  if (
    /access denied|you have been blocked|request blocked|attention required! \| cloudflare|sorry, you have been blocked|error 1020|error 1015|403 forbidden|403 error|pardon our interruption|are you a robot\?|enter the characters you see below|type the characters you see in this image|503 - service unavailable/.test(
      combined
    )
  ) {
    return "Website displayed an automated-access block or bot-protection page.";
  }
  if (
    titleLower.includes("robot check") ||
    (titleLower.includes("captcha") && !topText.includes("captcha passed"))
  ) {
    return "Website presented a robot/CAPTCHA verification page.";
  }
  if (
    /sorry! something went wrong|to discuss automated access to amazon data/.test(combined) &&
    topText.length < 700
  ) {
    return "Website returned an automated-access restriction or interstitial page.";
  }
  return null;
}

export interface ParsedPrice {
  numeric: number | null;
  currency: string | null;
  display: string;
}

const CURRENCY_MAP: Array<{ pattern: RegExp; code: string }> = [
  { pattern: /₹|\bINR\b|\bRs\.?\b/i, code: "INR" },
  { pattern: /\bUSD\b|\bUS\$\b/i, code: "USD" },
  { pattern: /€|\bEUR\b/i, code: "EUR" },
  { pattern: /£|\bGBP\b/i, code: "GBP" },
  { pattern: /¥|\bJPY\b/i, code: "JPY" },
  { pattern: /\bCAD\b|\bCA\$\b/i, code: "CAD" },
  { pattern: /\bAUD\b|\bAU\$\b/i, code: "AUD" },
  { pattern: /\bSGD\b|\bS\$\b/i, code: "SGD" },
  { pattern: /\bAED\b/i, code: "AED" },
  { pattern: /\$/i, code: "USD" },
];

export function normalizeCurrencyCode(raw: unknown): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  for (const entry of CURRENCY_MAP) {
    if (entry.pattern.test(s)) return entry.code;
  }
  return s.toUpperCase();
}

export function parsePriceParts(raw: unknown, fallbackCurrency?: string | null): ParsedPrice {
  const normalizedFallback = fallbackCurrency ? normalizeCurrencyCode(fallbackCurrency) : null;
  if (raw === null || raw === undefined) {
    return { numeric: null, currency: normalizedFallback || null, display: "" };
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const cur = normalizedFallback || null;
    return { numeric: raw, currency: cur, display: cur ? `${cur} ${raw}` : String(raw) };
  }
  const str = String(raw).trim();
  if (!str || /^(n\/a|na|none|null|unknown|unavailable|tbd|-|—)$/i.test(str)) {
    return { numeric: null, currency: normalizedFallback || null, display: "" };
  }
  let currency: string | null = normalizedFallback || null;
  for (const entry of CURRENCY_MAP) {
    if (entry.pattern.test(str)) {
      currency = entry.code;
      break;
    }
  }
  const numMatch = str.replace(/,/g, "").match(/(\d+(?:\.\d{1,2})?)/);
  const numeric = numMatch ? Number(numMatch[1]) : null;
  return {
    numeric: numeric !== null && Number.isFinite(numeric) ? numeric : null,
    currency,
    display: str,
  };
}

export function isPlaceholderValue(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === "number") return !Number.isFinite(val);
  const s = String(val).trim();
  if (!s) return true;
  return /^(n\/a|na|none|null|undefined|unknown|unavailable|not available|not found|tbd|pending|-|—)$/i.test(
    s
  );
}

/**
 * Generates a canonical deduplication key that preserves distinct editions/variants/platforms
 * while merging repeated sightings of the exact same product/item across tracking URLs.
 */
export function computeRecordMergeKey(record: Record<string, unknown>): string {
  const directUrl = unwrapAndNormalizeUrl(
    String(record.product_url || record.direct_url || record.url || "")
  );
  if (directUrl && /^https?:\/\//i.test(directUrl) && !isSearchResultsUrl(directUrl)) {
    return `url:${directUrl.toLowerCase()}`;
  }

  const name = String(record.name || record.title || record.product_name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const edition = String(record.edition || record.variant || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const platform = String(record.platform || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const sourceHost = getUrlHostname(String(record.source_url || record._source_url || ""));

  if (name) {
    return `item:${sourceHost}|${name}|${edition}|${platform}`;
  }

  const normalizedEntries = Object.keys(record)
    .filter((k) => !k.startsWith("_"))
    .sort()
    .map((k) => [k, String(record[k] ?? "").trim().toLowerCase()]);
  return `sig:${JSON.stringify(normalizedEntries)}`;
}

const VERIFICATION_RANK: Record<string, number> = {
  verified: 4,
  partial: 3,
  unavailable: 2,
  unverified: 1,
};

export function mergeTwoRecords(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  const exRank = VERIFICATION_RANK[String(existing.verification_status || "unverified")] ?? 0;
  const inRank = VERIFICATION_RANK[String(incoming.verification_status || "unverified")] ?? 0;

  for (const [key, val] of Object.entries(incoming)) {
    if (val === undefined || val === null) continue;
    const prev = merged[key];
    const prevEmpty = isPlaceholderValue(prev);
    const nextEmpty = isPlaceholderValue(val);

    if (key === "verification_status") {
      merged[key] = inRank >= exRank ? val : prev;
    } else if (key === "missing_fields" || key === "missing_fields_reason") {
      merged[key] = inRank >= exRank ? val : prev;
    } else if (prevEmpty && !nextEmpty) {
      merged[key] = val;
    } else if (!nextEmpty && inRank >= exRank) {
      merged[key] = val;
    }
  }
  return merged;
}

/**
 * Checks whether a numeric price token plausibly appears in observed live page content.
 * Used as an anti-hallucination guard when saving records from the current active page.
 */
export function doesPriceAppearInText(priceNum: number, haystack: string): boolean {
  if (!Number.isFinite(priceNum) || !haystack) return false;
  const cleanHaystack = haystack.replace(/,/g, "");
  const intStr = Math.floor(priceNum).toString();
  const exactStr = Number.isInteger(priceNum) ? intStr : priceNum.toFixed(2).replace(/\.00$/, "");
  const pattern = new RegExp(`(?<!\\d)${exactStr.replace(".", "\\.")}(?!\\d)`);
  if (pattern.test(cleanHaystack)) return true;
  if (Number.isInteger(priceNum) || Math.abs(priceNum - Math.round(priceNum)) < 0.01) {
    const intPattern = new RegExp(`(?<!\\d)${intStr}(?!\\d)`);
    if (intPattern.test(cleanHaystack)) return true;
  }
  return false;
}

function normalizeFieldKey(field: string): string {
  return field.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function getFieldValue(record: Record<string, unknown>, requestedField: string): unknown {
  const norm = normalizeFieldKey(requestedField);
  if (norm in record && !isPlaceholderValue(record[norm])) return record[norm];

  for (const [k, v] of Object.entries(record)) {
    if (normalizeFieldKey(k) === norm && !isPlaceholderValue(v)) return v;
  }

  // Original / MRP / list price
  if (
    norm === "mrp" ||
    norm === "original_price" ||
    norm === "list_price" ||
    norm === "regular_price" ||
    norm === "retail_price" ||
    /(original|mrp|list|regular|retail).*price/.test(norm)
  ) {
    return record.original_price ?? record.mrp;
  }

  // Current / sale price
  if (
    norm === "price" ||
    norm === "current_price" ||
    norm === "cost" ||
    norm === "sale_price" ||
    norm === "selling_price" ||
    norm === "offer_price" ||
    norm === "amount" ||
    /(^|_)(price|cost)$/.test(norm)
  ) {
    return record.current_price ?? record.price;
  }

  // Source URL
  if (norm === "source_url" || /^source_(url|link)/.test(norm)) {
    return record.source_url ?? record._source_url;
  }

  // Direct product / item URL
  if (
    norm === "url" ||
    norm === "link" ||
    norm === "href" ||
    norm === "product_url" ||
    norm === "direct_url" ||
    /(^|_)(url|link|href)$/.test(norm)
  ) {
    return record.product_url ?? record.direct_url ?? record.url;
  }

  // Reviews vs rating
  if (
    norm === "reviews" ||
    norm === "review_count" ||
    norm === "ratings_count" ||
    norm === "num_reviews" ||
    /review/.test(norm)
  ) {
    return record.review_count ?? record.reviews;
  }
  if (norm === "rating" || norm === "stars" || norm === "score" || /rating/.test(norm)) {
    return record.rating;
  }

  // Availability / stock
  if (
    norm === "stock" ||
    norm === "availability" ||
    norm === "in_stock" ||
    norm === "stock_status" ||
    /avail|stock/.test(norm)
  ) {
    return record.availability ?? record.stock;
  }

  // Edition / variant / version
  if (norm === "edition" || norm === "variant" || norm === "version" || /edition|variant/.test(norm)) {
    return record.edition ?? record.variant;
  }

  // Platform / console
  if (norm === "platform" || norm === "console" || /platform|console/.test(norm)) {
    return record.platform;
  }

  // Discount / offer
  if (norm === "discount" || norm === "savings" || /discount|savings/.test(norm)) {
    return record.discount;
  }

  // Currency
  if (norm === "currency" || /currency/.test(norm)) {
    return record.currency;
  }

  // Specifications / specs
  if (norm === "specs" || norm === "specifications" || /spec|feature/.test(norm)) {
    return record.specifications ?? record.specs;
  }

  // Description / summary
  if (norm === "description" || norm === "summary" || norm === "desc" || /description/.test(norm)) {
    return record.description;
  }

  // Title / product / game / book / customer / item name (checked after specific attributes like edition/platform/seller)
  if (
    norm === "title" ||
    norm === "name" ||
    norm === "product_name" ||
    norm === "product" ||
    (/(^|_)(name|title)$/.test(norm) &&
      !/(seller|brand|vendor|store|site|company|author|publisher|edition|variant|platform)/.test(norm))
  ) {
    return (
      record.name ??
      record.title ??
      record.product_name ??
      record.customer_name ??
      record.client_name ??
      record.job_title ??
      record.subject ??
      record.heading
    );
  }

  return record[norm];
}

export function evaluateRecordVerification(
  record: Record<string, unknown>,
  requiredFields: string[],
  visitedUrls: Set<string>,
  options?: { explicitlyUnavailable?: boolean; priceVerifiedOnPage?: boolean }
): {
  status: RecordVerificationStatus;
  missingFields: string[];
  notes: string[];
} {
  const missingFields: string[] = [];
  const notes: string[] = [];

  if (options?.explicitlyUnavailable) {
    return {
      status: "unavailable",
      missingFields: requiredFields.filter((f) => isPlaceholderValue(getFieldValue(record, f))),
      notes: [
        String(
          record.missing_fields_reason ||
            "Item was verified unavailable or out of stock on the live source page."
        ),
      ],
    };
  }

  const productUrl = unwrapAndNormalizeUrl(
    String(record.product_url || record.direct_url || "")
  );
  const sourceUrl = unwrapAndNormalizeUrl(
    String(record.source_url || record._source_url || "")
  );

  if (productUrl && isSearchResultsUrl(productUrl)) {
    missingFields.push("direct_product_url");
    notes.push("URL points to a search results page rather than a direct product/item page.");
  }

  if (sourceUrl && visitedUrls.size > 0) {
    const normalizedVisited = new Set(Array.from(visitedUrls).map((u) => unwrapAndNormalizeUrl(u)));
    const sourceHost = getUrlHostname(sourceUrl);
    const matchesVisited =
      normalizedVisited.has(sourceUrl) ||
      Array.from(normalizedVisited).some(
        (v) => v.startsWith(sourceUrl) || sourceUrl.startsWith(v) || (sourceHost && getUrlHostname(v) === sourceHost)
      );
    if (!matchesVisited) {
      notes.push("Source URL was not directly opened in the active browser session.");
    }
  } else if (!sourceUrl) {
    missingFields.push("source_url");
    notes.push("Missing source URL provenance.");
  }

  const effectiveRequired =
    requiredFields.length > 0 ? requiredFields : ["name", "source_url"];

  for (const field of effectiveRequired) {
    const val = getFieldValue(record, field);
    if (isPlaceholderValue(val)) {
      const norm = normalizeFieldKey(field);
      if (!missingFields.includes(norm)) missingFields.push(norm);
    }
  }

  if (options?.priceVerifiedOnPage === false && !isPlaceholderValue(record.current_price)) {
    notes.push("Claimed price could not be matched verbatim against the live page DOM; marked unverified.");
    return { status: "unverified", missingFields, notes };
  }

  if (record.missing_fields_reason && !notes.includes(String(record.missing_fields_reason))) {
    notes.push(String(record.missing_fields_reason));
  }

  if (missingFields.length === 0 && notes.every((n) => !/not directly opened|search results page|could not be matched/i.test(n))) {
    return { status: "verified", missingFields: [], notes };
  }

  if (missingFields.length > 0 && missingFields.length < effectiveRequired.length) {
    return { status: "partial", missingFields, notes };
  }

  return { status: "unverified", missingFields, notes };
}

export function wantsReportFromInstruction(instruction: string, mode?: ResearchMode): boolean {
  if (mode === "multi_item") return true;
  if (
    /\b(report|excel|xlsx|csv|docx|spreadsheet|sheet|table|list|all|compare|comparison|collect|extract|export|download|research|catalog|catalogue|findings|word\s+(?:doc|document|file|version|report)|ms\s+word)\b/i.test(
      instruction
    )
  ) {
    return true;
  }
  return (
    /(?:prepare|create|generate|save|export|make|format|produce|write|compile|build|give\s+me)\b[^.!?\n]{0,60}\bpdf\b/i.test(
      instruction
    ) ||
    /\bpdf\s+(?:report|version|document|file|summary)\b/i.test(instruction) ||
    /\b(?:in|as|to|into)\s+pdf\b/i.test(instruction)
  );
}
