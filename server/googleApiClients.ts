import {
  defaultTokenStore,
  getValidGoogleAccessToken,
  redactGoogleSecrets,
  type EncryptedGoogleTokenStore,
} from "./googleOAuth.ts";

const ALLOWED_GOOGLE_API_HOSTS = new Set([
  "gmail.googleapis.com",
  "www.googleapis.com",
  "docs.googleapis.com",
  "sheets.googleapis.com",
]);

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TEXT_CHARS = 12_000;
const MAX_SHEET_ROWS = 100;
const MAX_SHEET_COLS = 30;
const MAX_LIST_RESULTS = 25;

export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
export const DRIVE_READONLY_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const DOCS_READONLY_SCOPE = "https://www.googleapis.com/auth/documents.readonly";
export const SHEETS_READONLY_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
export const CALENDAR_READONLY_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";

export type GoogleApiErrorCode =
  | "not_connected"
  | "config_missing"
  | "insufficient_permissions"
  | "auth_expired"
  | "rate_limited"
  | "not_found"
  | "invalid_input"
  | "timeout"
  | "api_error";

export class GoogleApiError extends Error {
  readonly code: GoogleApiErrorCode;
  readonly status: number | null;
  readonly requiredScopes: string[];
  readonly service: string;

  constructor(
    message: string,
    options: {
      code: GoogleApiErrorCode;
      service: string;
      status?: number | null;
      requiredScopes?: string[];
    }
  ) {
    super(redactGoogleSecrets(message));
    this.name = "GoogleApiError";
    this.code = options.code;
    this.service = options.service;
    this.status = options.status ?? null;
    this.requiredScopes = options.requiredScopes ?? [];
  }
}

export interface GoogleApiCallOptions {
  fetchImpl?: typeof fetch;
  tokenStore?: EncryptedGoogleTokenStore;
  timeoutMs?: number;
}

function assertAllowedGoogleApiUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error("Google API requests must use HTTPS.");
  }
  if (!ALLOWED_GOOGLE_API_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Host ${parsed.hostname} is not an allowed Google API endpoint.`);
  }
  return parsed;
}

function sanitizeId(raw: string, label: string): string {
  const clean = String(raw || "").trim();
  if (!clean || clean.length > 256 || !/^[A-Za-z0-9._-]+$/.test(clean)) {
    throw new GoogleApiError(`Invalid ${label}.`, {
      code: "invalid_input",
      service: "google",
      status: 400,
    });
  }
  return clean;
}

function clampResults(value: number | undefined, fallback = 10): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(MAX_LIST_RESULTS, Math.floor(value as number)));
}

function truncateText(text: string, max = MAX_TEXT_CHARS): string {
  const clean = String(text || "");
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}\n...[truncated ${clean.length - max} chars]`;
}

async function resolveAccessTokenForService(
  ownerId: string,
  service: string,
  acceptableScopes: string[],
  options?: GoogleApiCallOptions
): Promise<string> {
  const store = options?.tokenStore ?? defaultTokenStore;
  if (!store.hasKey()) {
    throw new GoogleApiError(
      "ZOP_OAUTH_ENCRYPTION_KEY is not configured in local .env.",
      { code: "config_missing", service, requiredScopes: acceptableScopes }
    );
  }
  const stored = store.load(ownerId);
  if (!stored) {
    throw new GoogleApiError(
      `Google Workspace is not connected. Authorize ${service} in Integrations to use this tool.`,
      { code: "not_connected", service, requiredScopes: [acceptableScopes[0]] }
    );
  }
  const granted = new Set(stored.scope.split(/\s+/).filter(Boolean));
  const matchedScope = acceptableScopes.find((scope) => granted.has(scope));
  if (!matchedScope) {
    throw new GoogleApiError(
      `Missing required Google permission for ${service}: grant ${acceptableScopes[0]} in Integrations.`,
      {
        code: "insufficient_permissions",
        service,
        status: 403,
        requiredScopes: [acceptableScopes[0]],
      }
    );
  }
  try {
    return await getValidGoogleAccessToken(ownerId, matchedScope, {
      fetchImpl: options?.fetchImpl,
      tokenStore: store,
    });
  } catch (err) {
    const msg = redactGoogleSecrets(err);
    const isPerm = /insufficient|missing required scope/i.test(msg);
    throw new GoogleApiError(msg, {
      code: isPerm ? "insufficient_permissions" : "auth_expired",
      service,
      status: isPerm ? 403 : 401,
      requiredScopes: [acceptableScopes[0]],
    });
  }
}

async function googleApiFetch(
  ownerId: string,
  service: string,
  acceptableScopes: string[],
  rawUrl: string,
  options?: GoogleApiCallOptions & { responseType?: "json" | "text" }
): Promise<{ json?: unknown; text?: string; status: number }> {
  const parsed = assertAllowedGoogleApiUrl(rawUrl);
  const accessToken = await resolveAccessTokenForService(ownerId, service, acceptableScopes, options);
  const fetchFn = options?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(parsed.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: options?.responseType === "text" ? "text/plain, text/csv, */*" : "application/json",
      },
      signal: controller.signal,
    });

    if (res.status === 401) {
      throw new GoogleApiError(
        `Google ${service} authorization expired or was revoked. Reconnect Google Workspace in Integrations.`,
        { code: "auth_expired", service, status: 401, requiredScopes: [acceptableScopes[0]] }
      );
    }
    if (res.status === 403) {
      const errBody = await res.json().catch(() => null) as { error?: { message?: string; status?: string } } | null;
      const detail = errBody?.error?.message ? ` (${redactGoogleSecrets(errBody.error.message)})` : "";
      throw new GoogleApiError(
        `Google ${service} returned HTTP 403 Forbidden${detail}. Check that the API is enabled in Google Cloud Console and the required scope is granted.`,
        { code: "insufficient_permissions", service, status: 403, requiredScopes: [acceptableScopes[0]] }
      );
    }
    if (res.status === 404) {
      throw new GoogleApiError(
        `Requested ${service} resource was not found.`,
        { code: "not_found", service, status: 404 }
      );
    }
    if (res.status === 429) {
      throw new GoogleApiError(
        `Google ${service} API rate limit exceeded. Wait a moment and retry.`,
        { code: "rate_limited", service, status: 429 }
      );
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new GoogleApiError(
        `Google ${service} API error (HTTP ${res.status}): ${redactGoogleSecrets(errText.slice(0, 300))}`,
        { code: "api_error", service, status: res.status }
      );
    }

    if (options?.responseType === "text") {
      const text = await res.text();
      return { text: truncateText(text), status: res.status };
    }
    const json = await res.json();
    return { json, status: res.status };
  } catch (err) {
    if (err instanceof GoogleApiError) throw err;
    if (err instanceof Error && err.name === "AbortError") {
      throw new GoogleApiError(`Google ${service} API request timed out after ${timeoutMs}ms.`, {
        code: "timeout",
        service,
        status: 504,
      });
    }
    throw new GoogleApiError(`Google ${service} API request failed: ${redactGoogleSecrets(err)}`, {
      code: "api_error",
      service,
    });
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Gmail (gmail.readonly)
// ---------------------------------------------------------------------------

export interface GmailMessageSummary {
  id: string;
  threadId: string | null;
  subject: string;
  from: string;
  to: string | null;
  date: string;
  snippet: string;
}

export interface GmailMessageDetail extends GmailMessageSummary {
  bodyText: string;
  labels: string[];
}

function getHeader(headers: Array<{ name?: string; value?: string }> | undefined, name: string): string {
  if (!Array.isArray(headers)) return "";
  const lower = name.toLowerCase();
  const match = headers.find((h) => String(h.name || "").toLowerCase() === lower);
  return String(match?.value || "");
}

function decodeBase64Url(input: string): string {
  const clean = String(input || "").replace(/-/g, "+").replace(/_/g, "/");
  if (!clean) return "";
  try {
    return Buffer.from(clean, "base64").toString("utf8");
  } catch {
    return "";
  }
}

interface GmailPayloadNode {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPayloadNode[];
  headers?: Array<{ name?: string; value?: string }>;
}

function extractGmailBodyText(payload: GmailPayloadNode | undefined): string {
  if (!payload) return "";
  const plainParts: string[] = [];
  const htmlParts: string[] = [];

  const visit = (node: GmailPayloadNode | undefined): void => {
    if (!node) return;
    const mime = String(node.mimeType || "").toLowerCase();
    if (mime === "text/plain" && node.body?.data) {
      plainParts.push(decodeBase64Url(node.body.data));
    } else if (mime === "text/html" && node.body?.data) {
      htmlParts.push(decodeBase64Url(node.body.data));
    }
    if (Array.isArray(node.parts)) {
      for (const part of node.parts) visit(part);
    }
  };

  visit(payload);
  if (plainParts.length > 0) {
    return truncateText(plainParts.join("\n\n").trim());
  }
  if (payload.body?.data) {
    const raw = decodeBase64Url(payload.body.data);
    return truncateText(raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
  }
  if (htmlParts.length > 0) {
    return truncateText(
      htmlParts
        .join("\n")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    );
  }
  return "";
}

export async function gmailSearchMessages(
  params: { ownerId: string; query?: string; maxResults?: number },
  options?: GoogleApiCallOptions
): Promise<{ query: string; count: number; messages: GmailMessageSummary[] }> {
  const maxResults = clampResults(params.maxResults, 10);
  const query = String(params.query || "").trim();
  const listUrl = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
  listUrl.searchParams.set("maxResults", String(maxResults));
  if (query) listUrl.searchParams.set("q", query);

  const listRes = await googleApiFetch(
    params.ownerId,
    "Gmail",
    [GMAIL_READONLY_SCOPE],
    listUrl.toString(),
    options
  );
  const listJson = (listRes.json || {}) as { messages?: Array<{ id?: string; threadId?: string }> };
  const refs = Array.isArray(listJson.messages) ? listJson.messages.slice(0, maxResults) : [];

  const summaries: GmailMessageSummary[] = [];
  for (const ref of refs) {
    if (!ref.id) continue;
    const msgUrl = new URL(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}`
    );
    msgUrl.searchParams.set("format", "metadata");
    msgUrl.searchParams.append("metadataHeaders", "Subject");
    msgUrl.searchParams.append("metadataHeaders", "From");
    msgUrl.searchParams.append("metadataHeaders", "To");
    msgUrl.searchParams.append("metadataHeaders", "Date");

    const msgRes = await googleApiFetch(
      params.ownerId,
      "Gmail",
      [GMAIL_READONLY_SCOPE],
      msgUrl.toString(),
      options
    );
    const msg = (msgRes.json || {}) as {
      id?: string;
      threadId?: string;
      snippet?: string;
      payload?: GmailPayloadNode;
    };
    const headers = msg.payload?.headers;
    summaries.push({
      id: String(msg.id || ref.id),
      threadId: msg.threadId || ref.threadId || null,
      subject: getHeader(headers, "Subject") || "(No subject)",
      from: getHeader(headers, "From") || "",
      to: getHeader(headers, "To") || null,
      date: getHeader(headers, "Date") || "",
      snippet: String(msg.snippet || ""),
    });
  }

  return { query, count: summaries.length, messages: summaries };
}

export async function gmailReadMessage(
  params: { ownerId: string; messageId: string },
  options?: GoogleApiCallOptions
): Promise<GmailMessageDetail> {
  const messageId = sanitizeId(params.messageId, "Gmail message ID");
  const msgUrl = new URL(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}`
  );
  msgUrl.searchParams.set("format", "full");
  const res = await googleApiFetch(
    params.ownerId,
    "Gmail",
    [GMAIL_READONLY_SCOPE],
    msgUrl.toString(),
    options
  );
  const msg = (res.json || {}) as {
    id?: string;
    threadId?: string;
    snippet?: string;
    labelIds?: string[];
    payload?: GmailPayloadNode;
  };
  const headers = msg.payload?.headers;
  return {
    id: String(msg.id || messageId),
    threadId: msg.threadId || null,
    subject: getHeader(headers, "Subject") || "(No subject)",
    from: getHeader(headers, "From") || "",
    to: getHeader(headers, "To") || null,
    date: getHeader(headers, "Date") || "",
    snippet: String(msg.snippet || ""),
    bodyText: extractGmailBodyText(msg.payload) || String(msg.snippet || ""),
    labels: Array.isArray(msg.labelIds) ? msg.labelIds : [],
  };
}

// ---------------------------------------------------------------------------
// Google Drive (drive.readonly or drive.file)
// ---------------------------------------------------------------------------

export interface DriveFileMetadata {
  id: string;
  name: string;
  mimeType: string;
  size: string | null;
  modifiedTime: string | null;
  webViewLink: string | null;
  owners: string[];
}

export async function driveSearchFiles(
  params: { ownerId: string; query?: string; mimeType?: string; maxResults?: number },
  options?: GoogleApiCallOptions
): Promise<{ query: string; count: number; files: DriveFileMetadata[] }> {
  const maxResults = clampResults(params.maxResults, 10);
  const clauses: string[] = ["trashed = false"];
  const rawQuery = String(params.query || "").trim();
  if (rawQuery) {
    const escaped = rawQuery.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    clauses.push(`(name contains '${escaped}' or fullText contains '${escaped}')`);
  }
  const mime = String(params.mimeType || "").trim();
  if (mime && /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(mime)) {
    clauses.push(`mimeType = '${mime}'`);
  }

  const url = new URL("https://www.googleapis.com/drive/v3/files");
  url.searchParams.set("q", clauses.join(" and "));
  url.searchParams.set("pageSize", String(maxResults));
  url.searchParams.set("fields", "files(id,name,mimeType,size,modifiedTime,webViewLink,owners(emailAddress,displayName))");
  url.searchParams.set("orderBy", "modifiedTime desc");

  const res = await googleApiFetch(
    params.ownerId,
    "Google Drive",
    [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE],
    url.toString(),
    options
  );
  const json = (res.json || {}) as {
    files?: Array<{
      id?: string;
      name?: string;
      mimeType?: string;
      size?: string;
      modifiedTime?: string;
      webViewLink?: string;
      owners?: Array<{ emailAddress?: string; displayName?: string }>;
    }>;
  };
  const files: DriveFileMetadata[] = (Array.isArray(json.files) ? json.files : []).map((f) => ({
    id: String(f.id || ""),
    name: String(f.name || ""),
    mimeType: String(f.mimeType || ""),
    size: f.size ?? null,
    modifiedTime: f.modifiedTime ?? null,
    webViewLink: f.webViewLink ?? null,
    owners: Array.isArray(f.owners)
      ? f.owners.map((o) => String(o.emailAddress || o.displayName || "")).filter(Boolean)
      : [],
  }));
  return { query: rawQuery, count: files.length, files };
}

export async function driveGetFileMetadata(
  params: { ownerId: string; fileId: string },
  options?: GoogleApiCallOptions
): Promise<DriveFileMetadata> {
  const fileId = sanitizeId(params.fileId, "Drive file ID");
  const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
  url.searchParams.set("fields", "id,name,mimeType,size,modifiedTime,webViewLink,owners(emailAddress,displayName)");
  const res = await googleApiFetch(
    params.ownerId,
    "Google Drive",
    [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE],
    url.toString(),
    options
  );
  const f = (res.json || {}) as {
    id?: string;
    name?: string;
    mimeType?: string;
    size?: string;
    modifiedTime?: string;
    webViewLink?: string;
    owners?: Array<{ emailAddress?: string; displayName?: string }>;
  };
  return {
    id: String(f.id || fileId),
    name: String(f.name || ""),
    mimeType: String(f.mimeType || ""),
    size: f.size ?? null,
    modifiedTime: f.modifiedTime ?? null,
    webViewLink: f.webViewLink ?? null,
    owners: Array.isArray(f.owners)
      ? f.owners.map((o) => String(o.emailAddress || o.displayName || "")).filter(Boolean)
      : [],
  };
}

export async function driveReadSupportedFile(
  params: { ownerId: string; fileId: string },
  options?: GoogleApiCallOptions
): Promise<{ metadata: DriveFileMetadata; content: string; contentType: string; unsupported?: boolean }> {
  const metadata = await driveGetFileMetadata(params, options);
  const mime = metadata.mimeType;

  if (mime === "application/vnd.google-apps.document") {
    const url = new URL(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(metadata.id)}/export`
    );
    url.searchParams.set("mimeType", "text/plain");
    const res = await googleApiFetch(
      params.ownerId,
      "Google Drive",
      [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE],
      url.toString(),
      { ...options, responseType: "text" }
    );
    return { metadata, content: res.text || "", contentType: "text/plain" };
  }

  if (mime === "application/vnd.google-apps.spreadsheet") {
    const url = new URL(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(metadata.id)}/export`
    );
    url.searchParams.set("mimeType", "text/csv");
    const res = await googleApiFetch(
      params.ownerId,
      "Google Drive",
      [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE],
      url.toString(),
      { ...options, responseType: "text" }
    );
    return { metadata, content: res.text || "", contentType: "text/csv" };
  }

  if (mime === "application/vnd.google-apps.presentation") {
    const url = new URL(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(metadata.id)}/export`
    );
    url.searchParams.set("mimeType", "text/plain");
    const res = await googleApiFetch(
      params.ownerId,
      "Google Drive",
      [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE],
      url.toString(),
      { ...options, responseType: "text" }
    );
    return { metadata, content: res.text || "", contentType: "text/plain" };
  }

  const isPlainText =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/csv";
  if (isPlainText) {
    const url = new URL(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(metadata.id)}`
    );
    url.searchParams.set("alt", "media");
    const res = await googleApiFetch(
      params.ownerId,
      "Google Drive",
      [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE],
      url.toString(),
      { ...options, responseType: "text" }
    );
    return { metadata, content: res.text || "", contentType: mime };
  }

  return {
    metadata,
    content: "",
    contentType: mime,
    unsupported: true,
  };
}

// ---------------------------------------------------------------------------
// Google Docs (documents.readonly)
// ---------------------------------------------------------------------------

interface DocsStructuralElement {
  paragraph?: {
    elements?: Array<{
      textRun?: { content?: string };
    }>;
  };
  table?: {
    tableRows?: Array<{
      tableCells?: Array<{
        content?: DocsStructuralElement[];
      }>;
    }>;
  };
}

function extractDocsText(elements: DocsStructuralElement[] | undefined): string {
  if (!Array.isArray(elements)) return "";
  const chunks: string[] = [];
  for (const el of elements) {
    if (el.paragraph?.elements) {
      const line = el.paragraph.elements.map((pe) => String(pe.textRun?.content || "")).join("");
      if (line) chunks.push(line);
    } else if (el.table?.tableRows) {
      for (const row of el.table.tableRows) {
        const cells = (row.tableCells || []).map((c) => extractDocsText(c.content).trim());
        chunks.push(`${cells.join(" | ")}\n`);
      }
    }
  }
  return chunks.join("");
}

export async function docsReadDocument(
  params: { ownerId: string; documentId: string },
  options?: GoogleApiCallOptions
): Promise<{ documentId: string; title: string; content: string; revisionId: string | null }> {
  const documentId = sanitizeId(params.documentId, "Google Docs document ID");
  const url = `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}`;
  const res = await googleApiFetch(
    params.ownerId,
    "Google Docs",
    [DOCS_READONLY_SCOPE],
    url,
    options
  );
  const doc = (res.json || {}) as {
    documentId?: string;
    title?: string;
    revisionId?: string;
    body?: { content?: DocsStructuralElement[] };
  };
  return {
    documentId: String(doc.documentId || documentId),
    title: String(doc.title || ""),
    content: truncateText(extractDocsText(doc.body?.content).trim()),
    revisionId: doc.revisionId ?? null,
  };
}

// ---------------------------------------------------------------------------
// Google Sheets (spreadsheets.readonly)
// ---------------------------------------------------------------------------

export interface SpreadsheetMetadata {
  spreadsheetId: string;
  title: string;
  sheets: Array<{
    sheetId: number;
    title: string;
    rowCount: number;
    columnCount: number;
  }>;
}

export async function sheetsGetSpreadsheetMetadata(
  params: { ownerId: string; spreadsheetId: string },
  options?: GoogleApiCallOptions
): Promise<SpreadsheetMetadata> {
  const spreadsheetId = sanitizeId(params.spreadsheetId, "Google Sheets spreadsheet ID");
  const url = new URL(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}`
  );
  url.searchParams.set("fields", "spreadsheetId,properties.title,sheets(properties(sheetId,title,gridProperties))");
  const res = await googleApiFetch(
    params.ownerId,
    "Google Sheets",
    [SHEETS_READONLY_SCOPE],
    url.toString(),
    options
  );
  const json = (res.json || {}) as {
    spreadsheetId?: string;
    properties?: { title?: string };
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        gridProperties?: { rowCount?: number; columnCount?: number };
      };
    }>;
  };
  return {
    spreadsheetId: String(json.spreadsheetId || spreadsheetId),
    title: String(json.properties?.title || ""),
    sheets: (Array.isArray(json.sheets) ? json.sheets : []).map((s) => ({
      sheetId: Number(s.properties?.sheetId ?? 0),
      title: String(s.properties?.title || ""),
      rowCount: Number(s.properties?.gridProperties?.rowCount ?? 0),
      columnCount: Number(s.properties?.gridProperties?.columnCount ?? 0),
    })),
  };
}

export async function sheetsReadValues(
  params: { ownerId: string; spreadsheetId: string; range?: string },
  options?: GoogleApiCallOptions
): Promise<{
  spreadsheetId: string;
  title: string;
  range: string;
  sheets: SpreadsheetMetadata["sheets"];
  headers: string[];
  rows: string[][];
  truncated: boolean;
}> {
  const metadata = await sheetsGetSpreadsheetMetadata(params, options);
  const requestedRange = String(params.range || "").trim();
  const fallbackSheet = metadata.sheets[0]?.title || "Sheet1";
  const effectiveRange = requestedRange || `${fallbackSheet}!A1:Z${MAX_SHEET_ROWS}`;

  const url = new URL(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(metadata.spreadsheetId)}/values/${encodeURIComponent(effectiveRange)}`
  );
  url.searchParams.set("majorDimension", "ROWS");
  const res = await googleApiFetch(
    params.ownerId,
    "Google Sheets",
    [SHEETS_READONLY_SCOPE],
    url.toString(),
    options
  );
  const json = (res.json || {}) as { range?: string; values?: unknown[][] };
  const rawRows = Array.isArray(json.values) ? json.values : [];
  const truncated = rawRows.length > MAX_SHEET_ROWS;
  const boundedRows = rawRows.slice(0, MAX_SHEET_ROWS).map((row) =>
    (Array.isArray(row) ? row : []).slice(0, MAX_SHEET_COLS).map((cell) => String(cell ?? ""))
  );
  const headers = boundedRows[0] || [];
  return {
    spreadsheetId: metadata.spreadsheetId,
    title: metadata.title,
    range: String(json.range || effectiveRange),
    sheets: metadata.sheets,
    headers,
    rows: boundedRows,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// Google Calendar (calendar.readonly)
// ---------------------------------------------------------------------------

export interface CalendarEventItem {
  id: string;
  summary: string;
  start: string | null;
  end: string | null;
  location: string | null;
  description: string;
  attendeesCount: number;
  htmlLink: string | null;
  status: string | null;
}

export async function calendarListEvents(
  params: {
    ownerId: string;
    calendarId?: string;
    timeMin?: string;
    timeMax?: string;
    query?: string;
    maxResults?: number;
  },
  options?: GoogleApiCallOptions
): Promise<{ count: number; events: CalendarEventItem[] }> {
  const calendarId = String(params.calendarId || "primary").trim() || "primary";
  const maxResults = clampResults(params.maxResults, 15);
  const url = new URL(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`
  );
  url.searchParams.set("singleEvents", "true");
  url.searchParams.set("orderBy", "startTime");
  url.searchParams.set("maxResults", String(maxResults));
  if (params.timeMin) url.searchParams.set("timeMin", params.timeMin);
  if (params.timeMax) url.searchParams.set("timeMax", params.timeMax);
  if (params.query) url.searchParams.set("q", String(params.query).trim());

  const res = await googleApiFetch(
    params.ownerId,
    "Google Calendar",
    [CALENDAR_READONLY_SCOPE],
    url.toString(),
    options
  );
  const json = (res.json || {}) as {
    items?: Array<{
      id?: string;
      summary?: string;
      start?: { dateTime?: string; date?: string };
      end?: { dateTime?: string; date?: string };
      location?: string;
      description?: string;
      attendees?: unknown[];
      htmlLink?: string;
      status?: string;
    }>;
  };
  const items = Array.isArray(json.items) ? json.items : [];
  const events: CalendarEventItem[] = items.map((e) => ({
    id: String(e.id || ""),
    summary: String(e.summary || "(Untitled event)"),
    start: e.start?.dateTime || e.start?.date || null,
    end: e.end?.dateTime || e.end?.date || null,
    location: e.location ?? null,
    description: truncateText(String(e.description || ""), 500),
    attendeesCount: Array.isArray(e.attendees) ? e.attendees.length : 0,
    htmlLink: e.htmlLink ?? null,
    status: e.status ?? null,
  }));
  return { count: events.length, events };
}
