import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as store from "./store.ts";
import { validateNavigationUrl } from "./urlSafety.ts";
import type {
  DownloadFileCategory,
  DownloadRecord,
  DuplicatePolicy,
} from "./types.ts";

export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MB safety cap
const MAX_REDIRECT_HOPS = 5;
const HONEST_USER_AGENT = "Z-Operator/1.0 (+download-bridge)";

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

export function sanitizeFilename(rawName: string, fallback = "download"): string {
  let name = String(rawName || "")
    .replace(/\0/g, "")
    .replace(/^.*[\\/]/, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");

  if (!name || name === "." || name === "..") {
    name = fallback;
  }

  const extIdx = name.lastIndexOf(".");
  const base = extIdx > 0 ? name.slice(0, extIdx) : name;
  const ext = extIdx > 0 ? name.slice(extIdx) : "";
  const safeBase = WINDOWS_RESERVED_NAMES.has(base.toUpperCase()) ? `_${base}` : base;
  const maxBaseLen = Math.max(1, 180 - ext.length);
  return `${safeBase.slice(0, maxBaseLen)}${ext}`;
}

/**
 * Validates and normalizes a user-chosen destination folder label.
 * Allows only the 3 safe Windows roots ("Downloads", "Documents", "Desktop")
 * plus optional relative subfolders with no traversal segments.
 */
export function sanitizeDestinationFolder(rawFolder?: string | null): string {
  const input = String(rawFolder || "Downloads")
    .replace(/\0/g, "")
    .replace(/\\/g, "/")
    .trim();
  if (!input) return "Downloads";

  const allowedRoots = new Map([
    ["downloads", "Downloads"],
    ["documents", "Documents"],
    ["desktop", "Desktop"],
  ]);

  const segments = input.split("/").filter(Boolean);
  if (segments.length === 0) return "Downloads";

  const firstLower = segments[0].toLowerCase();
  const rootLabel = allowedRoots.get(firstLower);
  if (!rootLabel) {
    // Reject absolute drive paths (e.g., C:/Windows) or arbitrary roots
    return "Downloads";
  }

  const safeSub: string[] = [];
  for (const seg of segments.slice(1)) {
    const cleaned = seg
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
      .trim()
      .replace(/[. ]+$/, "");
    if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..")) {
      continue;
    }
    if (WINDOWS_RESERVED_NAMES.has(cleaned.toUpperCase())) continue;
    safeSub.push(cleaned.slice(0, 64));
    if (safeSub.length >= 4) break;
  }

  return safeSub.length > 0 ? `${rootLabel}/${safeSub.join("/")}` : rootLabel;
}

export function normalizeDuplicatePolicy(raw?: string | null): DuplicatePolicy {
  const v = String(raw || "rename").toLowerCase().trim();
  if (v === "overwrite" || v === "skip") return v;
  return "rename";
}

export function detectFileCategory(filename: string, mimeType: string): DownloadFileCategory {
  const lowerName = filename.toLowerCase();
  const lowerMime = mimeType.toLowerCase();

  if (lowerMime.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/.test(lowerName)) {
    return "image";
  }
  if (lowerMime === "application/pdf" || lowerName.endsWith(".pdf")) {
    return "pdf";
  }
  if (
    lowerMime.includes("spreadsheet") ||
    lowerMime.includes("excel") ||
    lowerMime === "text/csv" ||
    /\.(xlsx?|csv|ods|tsv)$/.test(lowerName)
  ) {
    return "spreadsheet";
  }
  if (
    lowerMime.includes("wordprocessingml") ||
    lowerMime.includes("msword") ||
    lowerMime === "text/plain" ||
    lowerMime === "application/rtf" ||
    /\.(docx?|odt|rtf|txt|md|pptx?)$/.test(lowerName)
  ) {
    return "document";
  }
  if (
    lowerMime.includes("zip") ||
    lowerMime.includes("tar") ||
    lowerMime.includes("gzip") ||
    lowerMime.includes("7z") ||
    /\.(zip|tar|gz|tgz|rar|7z)$/.test(lowerName)
  ) {
    return "archive";
  }
  if (lowerMime.includes("json") || lowerName.endsWith(".json")) {
    return "report";
  }
  return "other";
}

const MIME_TO_EXT: Record<string, string> = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "text/csv": ".csv",
  "application/json": ".json",
  "text/plain": ".txt",
  "application/zip": ".zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
};

function extractFilenameFromHeadersAndUrl(
  urlStr: string,
  contentDisposition: string | null,
  mimeType: string
): string {
  if (contentDisposition) {
    const utf8Match = contentDisposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) {
      try {
        return sanitizeFilename(decodeURIComponent(utf8Match[1].trim()));
      } catch {
        // Fall through
      }
    }
    const quotedMatch = contentDisposition.match(/filename\s*=\s*"([^"]+)"/i);
    if (quotedMatch?.[1]) {
      return sanitizeFilename(quotedMatch[1]);
    }
    const bareMatch = contentDisposition.match(/filename\s*=\s*([^;\s]+)/i);
    if (bareMatch?.[1]) {
      return sanitizeFilename(bareMatch[1]);
    }
  }

  try {
    const u = new URL(urlStr);
    const seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
    if (seg && seg.length > 0) {
      let cleaned = sanitizeFilename(seg);
      if (!cleaned.includes(".")) {
        const cleanMime = mimeType.split(";")[0].trim().toLowerCase();
        const ext = MIME_TO_EXT[cleanMime];
        if (ext) cleaned += ext;
      }
      return cleaned;
    }
  } catch {
    // Fall through
  }

  const cleanMime = mimeType.split(";")[0].trim().toLowerCase();
  const ext = MIME_TO_EXT[cleanMime] || "";
  return sanitizeFilename(`download${ext}`);
}

export function resolveStagedFilePath(storedName: string): string | null {
  const safeStored = path.basename(String(storedName || ""));
  if (!safeStored) return null;
  const baseDir = path.resolve(store.DOWNLOADS_DIR);
  const resolved = path.resolve(baseDir, safeStored);
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  return resolved;
}

export function deleteStagedFileIfPresent(storedName: string | null | undefined): void {
  if (!storedName) return;
  const full = resolveStagedFilePath(storedName);
  if (!full) return;
  try {
    if (fs.existsSync(full)) fs.unlinkSync(full);
  } catch {
    // Ignore cleanup errors
  }
}

export async function downloadUrlToStaging(
  recordId: string,
  options?: {
    blockPrivateNetworks?: boolean;
    appPort?: number;
    maxBytes?: number;
    timeoutMs?: number;
    onProgress?: (record: DownloadRecord) => void;
    allowLocalTestHost?: boolean; // Strictly for unit tests against loopback mock server
  }
): Promise<DownloadRecord> {
  const existing = store.getDownloadRecord(recordId);
  if (!existing) throw new Error("Download record not found.");
  if (!existing.source_url) throw new Error("Download record has no source URL.");

  const maxBytes = Math.min(options?.maxBytes ?? MAX_DOWNLOAD_BYTES, MAX_DOWNLOAD_BYTES);
  const timeoutMs = Math.min(Math.max(options?.timeoutMs ?? 45_000, 3_000), 120_000);
  const blockPrivate = options?.blockPrivateNetworks ?? true;

  let currentUrl = existing.source_url.trim();
  const startedRec = store.updateDownloadRecord(recordId, {
    status: "downloading",
    progress: 0,
    bytes_downloaded: 0,
    error_message: null,
  });
  if (startedRec && options?.onProgress) options.onProgress(startedRec);

  try {
    let resp: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      if (!options?.allowLocalTestHost) {
        const check = await validateNavigationUrl(currentUrl, {
          blockPrivateNetworks: blockPrivate,
          appPort: options?.appPort,
          allowLocalDemo: false,
        });
        if (!check.allowed) {
          throw new Error(check.reason || "Download URL blocked by security policy.");
        }
        currentUrl = check.normalizedUrl || currentUrl;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        resp = await fetch(currentUrl, {
          method: "GET",
          redirect: "manual",
          headers: {
            "User-Agent": HONEST_USER_AGENT,
            Accept: "*/*",
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get("location");
        if (!loc) break;
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      break;
    }

    if (!resp) {
      throw new Error("No response received from target URL.");
    }
    if (!resp.ok) {
      throw new Error(`Website returned HTTP ${resp.status} while downloading file.`);
    }

    const mimeType = (resp.headers.get("content-type") || "application/octet-stream")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const contentLengthHeader = resp.headers.get("content-length");
    const declaredSize = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      throw new Error(
        `File exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB limit).`
      );
    }

    const inferredName = extractFilenameFromHeadersAndUrl(
      currentUrl,
      resp.headers.get("content-disposition"),
      mimeType
    );
    const chosenFilename =
      existing.safe_filename && existing.safe_filename !== "download"
        ? sanitizeFilename(existing.safe_filename)
        : inferredName;
    const category = detectFileCategory(chosenFilename, mimeType);
    const storedName = `${recordId}.bin`;
    const storedPath = resolveStagedFilePath(storedName);
    if (!storedPath) {
      throw new Error("Failed to resolve safe staging path.");
    }

    const hash = crypto.createHash("sha256");
    const outStream = fs.createWriteStream(storedPath);
    let totalBytes = 0;
    let lastEmitAt = 0;

    try {
      if (!resp.body) {
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.byteLength > maxBytes) {
          throw new Error("File exceeded maximum allowed download size.");
        }
        hash.update(buf);
        totalBytes = buf.byteLength;
        await new Promise<void>((resolve, reject) => {
          outStream.write(buf, (err) => (err ? reject(err) : resolve()));
        });
      } else {
        const reader = resp.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(
              `File exceeded maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB limit).`
            );
          }
          hash.update(value);
          const ok = outStream.write(Buffer.from(value));
          if (!ok) {
            await new Promise<void>((resolve) => outStream.once("drain", resolve));
          }
          const now = Date.now();
          if (now - lastEmitAt >= 250) {
            lastEmitAt = now;
            const pct =
              declaredSize > 0
                ? Math.min(99, Math.round((totalBytes / declaredSize) * 100))
                : 50;
            const prog = store.updateDownloadRecord(recordId, {
              bytes_downloaded: totalBytes,
              size_bytes: declaredSize > 0 ? declaredSize : totalBytes,
              progress: pct,
            });
            if (prog && options?.onProgress) options.onProgress(prog);
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        outStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
    } catch (streamErr) {
      outStream.destroy();
      deleteStagedFileIfPresent(storedName);
      throw streamErr;
    }

    const digest = hash.digest("hex");
    const readyRec = store.updateDownloadRecord(recordId, {
      filename: chosenFilename,
      safe_filename: chosenFilename,
      mime_type: mimeType,
      file_category: category,
      size_bytes: totalBytes,
      bytes_downloaded: totalBytes,
      progress: 100,
      status: "ready",
      stored_path: storedName,
      sha256: digest,
      error_message: null,
    });
    if (readyRec && options?.onProgress) options.onProgress(readyRec);
    return readyRec!;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const failedRec = store.updateDownloadRecord(recordId, {
      status: "failed",
      error_message: msg.slice(0, 500),
    });
    if (failedRec && options?.onProgress) options.onProgress(failedRec);
    return failedRec!;
  }
}

export function savePlaywrightBufferToDownloads(input: {
  ownerId: string;
  taskId: string | null;
  sourceUrl: string | null;
  suggestedFilename: string;
  filePath: string;
  mimeType?: string;
  requireApproval?: boolean;
  destinationFolder?: string;
  duplicatePolicy?: DuplicatePolicy;
}): DownloadRecord {
  const id = crypto.randomUUID();
  const safeName = sanitizeFilename(input.suggestedFilename);
  const mime = input.mimeType || "application/octet-stream";
  const category = detectFileCategory(safeName, mime);
  const storedName = `${id}.bin`;
  const dest = resolveStagedFilePath(storedName);
  if (!dest) throw new Error("Invalid download staging destination.");

  const stat = fs.statSync(input.filePath);
  if (stat.size > MAX_DOWNLOAD_BYTES) {
    throw new Error(
      `Captured file exceeds maximum allowed size (${Math.round(MAX_DOWNLOAD_BYTES / (1024 * 1024))} MB limit).`
    );
  }
  const buf = fs.readFileSync(input.filePath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  fs.writeFileSync(dest, buf);

  const now = store.utcNowIso();
  const rec: DownloadRecord = {
    id,
    owner_id: input.ownerId,
    task_id: input.taskId,
    report_id: null,
    source_url: input.sourceUrl,
    filename: safeName,
    safe_filename: safeName,
    mime_type: mime,
    file_category: category,
    size_bytes: buf.byteLength,
    bytes_downloaded: buf.byteLength,
    progress: 100,
    status: input.requireApproval ? "pending_approval" : "ready",
    approval_id: null,
    duplicate_policy: normalizeDuplicatePolicy(input.duplicatePolicy),
    destination_folder: sanitizeDestinationFolder(input.destinationFolder),
    local_path: null,
    stored_path: storedName,
    sha256,
    error_message: null,
    created_at: now,
    updated_at: now,
    completed_at: null,
  };
  return store.createDownloadRecord(rec);
}
