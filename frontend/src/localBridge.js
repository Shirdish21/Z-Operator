import { apiFetch, downloadProtectedFile, formatReadableHttpError, getAuthHeaders } from "./api.js";

export const BRIDGE_BASE_URL = "http://127.0.0.1:47821";

// Strictly in-memory pairing token & native directory handle (never persisted to localStorage/sessionStorage)
let bridgeToken = "";
let bridgeConfig = null;
let nativeDirHandle = null;

const WINDOWS_RESERVED_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

export function setBridgePairingToken(token) {
  bridgeToken = String(token || "").trim();
  if (!bridgeToken) bridgeConfig = null;
}

export function getBridgePairingToken() {
  return bridgeToken;
}

export function getCachedBridgeConfig() {
  return bridgeConfig;
}

export function isRunningInIframe() {
  if (typeof window === "undefined") return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function getCurrentOriginInfo() {
  if (typeof window === "undefined") {
    return { origin: "", isHttps: false, inIframe: false };
  }
  return {
    origin: window.location.origin,
    isHttps: window.location.protocol === "https:",
    inIframe: isRunningInIframe(),
  };
}

function buildLocalhostUnreachableMessage(endpoint) {
  const { isHttps, inIframe, origin } = getCurrentOriginInfo();
  const base = `Could not reach the Windows Local Companion at ${BRIDGE_BASE_URL}${endpoint}.`;
  if (inIframe && isHttps) {
    return `${base} Either start-windows.bat is not running on your PC, or your browser is blocking this embedded HTTPS preview from accessing localhost (Local Network Access policy). Open Z-Operator in its own browser tab, allow Local network access for ${origin}, or use "Choose Local Folder" (no port needed).`;
  }
  if (isHttps) {
    return `${base} Make sure start-windows.bat is running on your PC (check http://127.0.0.1:47821 in a browser tab) and that Chrome/Edge allows Local network access for ${origin}. You can also use "Choose Local Folder" directly without the companion.`;
  }
  return `${base} Make sure start-windows.bat is running on your Windows PC and keeping the console window open on port 47821.`;
}

function sanitizeClientFilename(rawName) {
  let name = String(rawName || "")
    .replace(/\0/g, "")
    .replace(/^.*[\\/]/, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  if (!name || name === "." || name === "..") name = "download";
  const extIdx = name.lastIndexOf(".");
  const base = extIdx > 0 ? name.slice(0, extIdx) : name;
  const ext = extIdx > 0 ? name.slice(extIdx) : "";
  const safeBase = WINDOWS_RESERVED_NAMES.has(base.toUpperCase()) ? `_${base}` : base;
  return `${safeBase.slice(0, Math.max(1, 180 - ext.length))}${ext}`;
}

function extractSafeSubfolders(folderLabel) {
  const parts = String(folderLabel || "")
    .replace(/\0/g, "")
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length <= 1) return [];
  const safe = [];
  for (const seg of parts.slice(1)) {
    const cleaned = seg.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").trim().replace(/[. ]+$/, "");
    if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..")) continue;
    if (WINDOWS_RESERVED_NAMES.has(cleaned.toUpperCase())) continue;
    safe.push(cleaned.slice(0, 64));
    if (safe.length >= 4) break;
  }
  return safe;
}

async function computeSha256Hex(buffer) {
  if (typeof crypto === "undefined" || !crypto.subtle) return "";
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      mode: "cors",
      cache: "no-store",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function checkLocalBridgeHealth() {
  try {
    const resp = await fetchWithTimeout(`${BRIDGE_BASE_URL}/health`, { method: "GET" }, 2500);
    const contentType = resp.headers.get("content-type") || "";
    const raw = await resp.text();
    if (!resp.ok) {
      return {
        running: false,
        endpoint: `${BRIDGE_BASE_URL}/health`,
        reason: "http_error",
        error: formatReadableHttpError(resp.status, raw, contentType, `${BRIDGE_BASE_URL}/health`),
      };
    }
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
    if (data?.service !== "z-operator-local-bridge") {
      return {
        running: false,
        endpoint: `${BRIDGE_BASE_URL}/health`,
        reason: "wrong_service",
        error: "Another app responded on port 47821, not the Z-Operator Local Companion.",
      };
    }
    return { running: true, endpoint: `${BRIDGE_BASE_URL}/health`, ...data };
  } catch (err) {
    const isAbort = err && err.name === "AbortError";
    return {
      running: false,
      endpoint: `${BRIDGE_BASE_URL}/health`,
      reason: isAbort ? "timeout" : "unreachable_or_blocked",
      error: buildLocalhostUnreachableMessage("/health"),
    };
  }
}

export async function verifyAndConnectBridge(token) {
  const clean = String(token || "").trim();
  if (!clean) {
    throw new Error("Paste the Pairing Token printed by the local companion window.");
  }

  let resp;
  try {
    resp = await fetchWithTimeout(
      `${BRIDGE_BASE_URL}/config`,
      {
        method: "GET",
        headers: { "X-Zop-Bridge-Token": clean },
      },
      4500
    );
  } catch (err) {
    bridgeConfig = null;
    const isAbort = err && err.name === "AbortError";
    const msg = isAbort
      ? `Timed out waiting for the local companion at ${BRIDGE_BASE_URL}/config. Check that the console window is open and not paused.`
      : buildLocalhostUnreachableMessage("/config");
    const out = new Error(msg);
    out.endpoint = `${BRIDGE_BASE_URL}/config`;
    out.isCompanionError = true;
    throw out;
  }

  const contentType = resp.headers.get("content-type") || "";
  const raw = await resp.text();
  let data = null;
  if (raw && !contentType.toLowerCase().includes("text/html")) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
  }

  if (!resp.ok) {
    bridgeConfig = null;
    const msg =
      data?.error ||
      (resp.status === 401
        ? "Invalid Pairing Token. Copy the exact token shown in the companion console window (it changes on every restart)."
        : resp.status === 403
          ? `This site (${getCurrentOriginInfo().origin}) is not permitted by your companion. Restart it with --allow-origin="${getCurrentOriginInfo().origin}".`
          : formatReadableHttpError(resp.status, raw, contentType, `${BRIDGE_BASE_URL}/config`));
    const out = new Error(msg);
    out.status = resp.status;
    out.endpoint = `${BRIDGE_BASE_URL}/config`;
    out.isCompanionError = true;
    throw out;
  }

  if (!data || !data.ok) {
    bridgeConfig = null;
    throw new Error("Unexpected response from port 47821. Ensure you are running the latest z-operator-bridge.mjs.");
  }

  bridgeToken = clean;
  bridgeConfig = data;
  return data;
}

// ---- Secure Browser-Native Folder Saver (W3C File System Access API) ----
export function isNativeFolderPickerSupported() {
  return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";
}

export function getNativeFolderHandle() {
  return nativeDirHandle;
}

export function getNativeFolderName() {
  return nativeDirHandle?.name || "";
}

export function clearNativeFolder() {
  nativeDirHandle = null;
}

export async function pickNativeLocalFolder() {
  if (!isNativeFolderPickerSupported()) {
    throw new Error(
      "Direct folder selection is supported in desktop Chrome and Edge (and requires a top-level tab, not a restricted iframe). Use the Windows companion or Browser Download instead."
    );
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    nativeDirHandle = handle;
    return handle.name;
  } catch (err) {
    if (err && err.name === "AbortError") {
      return null; // User closed picker
    }
    if (err && err.name === "SecurityError") {
      throw new Error(
        "Your browser blocked direct folder selection inside this frame. Open Z-Operator in its own browser tab and click Choose Local Folder again."
      );
    }
    throw new Error(err?.message || "Could not open the folder picker.");
  }
}

async function fetchAuthenticatedDownloadBlob(downloadRecord, onProgress) {
  const endpoint = `/api/downloads/${encodeURIComponent(downloadRecord.id)}/file`;
  let resp;
  try {
    resp = await fetch(endpoint, {
      method: "GET",
      headers: getAuthHeaders(),
    });
  } catch {
    throw new Error(`Could not reach the Z-Operator backend (${endpoint}) to retrieve this file.`);
  }
  if (!resp.ok) {
    const contentType = resp.headers.get("content-type") || "";
    const raw = await resp.text().catch(() => "");
    let msg = "";
    if (raw && !contentType.toLowerCase().includes("text/html")) {
      try {
        const errData = JSON.parse(raw);
        if (errData?.detail) msg = errData.detail;
      } catch {
        // Fallback below
      }
    }
    if (!msg) {
      msg = formatReadableHttpError(resp.status, raw, contentType, endpoint);
    }
    throw new Error(msg);
  }

  const totalDeclared = Number(resp.headers.get("content-length") || downloadRecord.size_bytes || 0);
  const sha256 = resp.headers.get("x-zop-sha256") || downloadRecord.sha256 || "";
  const headerName = resp.headers.get("x-zop-filename");
  const filename = sanitizeClientFilename(
    headerName ? decodeURIComponent(headerName) : downloadRecord.safe_filename || downloadRecord.filename
  );

  let blob;
  if (resp.body && totalDeclared > 0 && onProgress) {
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        onProgress(Math.min(85, Math.round((received / totalDeclared) * 85)));
      }
    }
    blob = new Blob(chunks, { type: resp.headers.get("content-type") || "application/octet-stream" });
  } else {
    blob = await resp.blob();
    if (onProgress) onProgress(75);
  }

  return { blob, sha256: sha256.trim().toLowerCase(), filename };
}

async function resolveNativeFileHandle(dirHandle, safeFilename, policy) {
  const exists = async (name) => {
    try {
      await dirHandle.getFileHandle(name, { create: false });
      return true;
    } catch {
      return false;
    }
  };

  if (!(await exists(safeFilename))) {
    return { finalName: safeFilename, skipped: false, handle: await dirHandle.getFileHandle(safeFilename, { create: true }) };
  }
  if (policy === "skip") {
    return { finalName: safeFilename, skipped: true, handle: null };
  }
  if (policy === "overwrite") {
    return { finalName: safeFilename, skipped: false, handle: await dirHandle.getFileHandle(safeFilename, { create: true }) };
  }
  const extIdx = safeFilename.lastIndexOf(".");
  const base = extIdx > 0 ? safeFilename.slice(0, extIdx) : safeFilename;
  const ext = extIdx > 0 ? safeFilename.slice(extIdx) : "";
  for (let i = 1; i <= 999; i++) {
    const nextName = `${base} (${i})${ext}`;
    if (!(await exists(nextName))) {
      return { finalName: nextName, skipped: false, handle: await dirHandle.getFileHandle(nextName, { create: true }) };
    }
  }
  throw new Error("Too many duplicate files with the same name in the selected folder.");
}

export async function transferDownloadViaNativeFolder(downloadRecord, options = {}) {
  if (!nativeDirHandle) {
    throw new Error("Choose a local Windows folder first.");
  }
  const folderLabel = options.destinationFolder || downloadRecord.destination_folder || "Downloads";
  const policy = options.duplicatePolicy || downloadRecord.duplicate_policy || "rename";
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;

  // Re-verify write permission inside user gesture if needed
  if (typeof nativeDirHandle.queryPermission === "function") {
    const state = await nativeDirHandle.queryPermission({ mode: "readwrite" });
    if (state !== "granted" && typeof nativeDirHandle.requestPermission === "function") {
      const req = await nativeDirHandle.requestPermission({ mode: "readwrite" });
      if (req !== "granted") {
        throw new Error("Permission to write into the selected folder was denied.");
      }
    }
  }

  await apiFetch(`/api/downloads/${encodeURIComponent(downloadRecord.id)}/status`, {
    method: "POST",
    body: { status: "transferring", destination_folder: folderLabel, duplicate_policy: policy },
  }).catch(() => {});

  let { blob, sha256, filename } = await fetchAuthenticatedDownloadBlob(downloadRecord, onProgress);
  const buffer = await blob.arrayBuffer();
  if (sha256 && /^[0-9a-f]{64}$/.test(sha256)) {
    const actualSha = await computeSha256Hex(buffer);
    if (actualSha && actualSha !== sha256) {
      const msg = "SHA-256 checksum mismatch. File discarded for safety.";
      await apiFetch(`/api/downloads/${encodeURIComponent(downloadRecord.id)}/status`, {
        method: "POST",
        body: { status: "failed", error_message: msg },
      }).catch(() => {});
      throw new Error(msg);
    }
  }

  let targetDir = nativeDirHandle;
  const subParts = extractSafeSubfolders(folderLabel);
  for (const part of subParts) {
    targetDir = await targetDir.getDirectoryHandle(part, { create: true });
  }

  const resolved = await resolveNativeFileHandle(targetDir, filename, policy);
  if (!resolved.skipped && resolved.handle) {
    const writable = await resolved.handle.createWritable();
    await writable.write(buffer);
    await writable.close();
  }

  if (onProgress) onProgress(100);
  const displayPath = [nativeDirHandle.name, ...subParts, resolved.finalName].join("/");
  const finalStatus = resolved.skipped ? "skipped" : "completed";
  const updated = await apiFetch(`/api/downloads/${encodeURIComponent(downloadRecord.id)}/status`, {
    method: "POST",
    body: {
      status: finalStatus,
      filename: resolved.finalName,
      local_path: displayPath,
      destination_folder: folderLabel,
      duplicate_policy: policy,
      error_message:
        finalStatus === "skipped"
          ? "Skipped because a file with the same name already exists in the selected folder."
          : undefined,
    },
  });

  return {
    record: updated,
    bridge: {
      ok: true,
      status: finalStatus,
      filename: resolved.finalName,
      local_path: displayPath,
      mode: "native_folder",
    },
  };
}

export async function transferDownloadViaBridge(downloadRecord, options = {}) {
  const token = options.token || bridgeToken;
  const folder = options.destinationFolder || downloadRecord.destination_folder || "Downloads";
  const policy = options.duplicatePolicy || downloadRecord.duplicate_policy || "rename";
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;

  if (!token) {
    throw new Error("Local companion is not paired yet.");
  }

  await apiFetch(`/api/downloads/${encodeURIComponent(downloadRecord.id)}/status`, {
    method: "POST",
    body: {
      status: "transferring",
      destination_folder: folder,
      duplicate_policy: policy,
    },
  }).catch(() => {});

  let fetched;
  try {
    fetched = await fetchAuthenticatedDownloadBlob(downloadRecord, onProgress);
  } catch (err) {
    await apiFetch(`/api/downloads/${encodeURIComponent(downloadRecord.id)}/status`, {
      method: "POST",
      body: { status: "failed", error_message: err.message },
    }).catch(() => {});
    throw err;
  }

  const { blob, sha256, filename } = fetched;

  // Push bytes directly to localhost-only Windows companion
  let transferResp;
  try {
    transferResp = await fetch(`${BRIDGE_BASE_URL}/transfer`, {
      method: "POST",
      mode: "cors",
      headers: {
        "X-Zop-Bridge-Token": token,
        "X-Zop-Filename": encodeURIComponent(filename),
        "X-Zop-Folder": encodeURIComponent(folder),
        "X-Zop-Duplicate-Policy": policy,
        ...(sha256 ? { "X-Zop-Sha256": sha256 } : {}),
      },
      body: blob,
    });
  } catch {
    const errMsg = buildLocalhostUnreachableMessage("/transfer");
    await apiFetch(`/api/downloads/${encodeURIComponent(downloadRecord.id)}/status`, {
      method: "POST",
      body: { status: "failed", error_message: errMsg },
    }).catch(() => {});
    throw new Error(errMsg);
  }

  const transferContentType = transferResp.headers.get("content-type") || "";
  const transferRaw = await transferResp.text();
  let transferData = null;
  if (transferRaw && !transferContentType.toLowerCase().includes("text/html")) {
    try {
      transferData = JSON.parse(transferRaw);
    } catch {
      transferData = null;
    }
  }
  if (!transferResp.ok) {
    const errMsg =
      transferData?.error ||
      formatReadableHttpError(
        transferResp.status,
        transferRaw,
        transferContentType,
        `${BRIDGE_BASE_URL}/transfer`
      );
    await apiFetch(`/api/downloads/${encodeURIComponent(downloadRecord.id)}/status`, {
      method: "POST",
      body: { status: "failed", error_message: errMsg },
    }).catch(() => {});
    throw new Error(errMsg);
  }

  if (onProgress) onProgress(100);
  const finalStatus = transferData?.status === "skipped" ? "skipped" : "completed";
  const updated = await apiFetch(`/api/downloads/${encodeURIComponent(downloadRecord.id)}/status`, {
    method: "POST",
    body: {
      status: finalStatus,
      filename: transferData?.filename || filename,
      local_path: transferData?.local_path || null,
      destination_folder: folder,
      duplicate_policy: policy,
      error_message:
        finalStatus === "skipped"
          ? "Skipped because a file with the same name already exists in the destination folder."
          : undefined,
    },
  });
  return { record: updated, bridge: transferData };
}

export async function downloadViaBrowserFallback(downloadRecord) {
  await downloadProtectedFile(
    `/api/downloads/${encodeURIComponent(downloadRecord.id)}/file`,
    downloadRecord.safe_filename || downloadRecord.filename
  );
}

/**
 * Convenience helper for ReportsView / ReportPanel:
 * prefers (1) paired Local Companion, (2) browser-native chosen folder,
 * otherwise falls back transparently to a normal browser download.
 */
export async function saveReportWithBridgeOrFallback(report) {
  if (bridgeToken) {
    const health = await checkLocalBridgeHealth();
    if (health.running) {
      const queued = await apiFetch("/api/downloads", {
        method: "POST",
        body: {
          report_id: report.id,
          filename: report.filename,
          destination_folder: "Downloads",
          duplicate_policy: "rename",
          require_approval: false,
        },
      });
      const res = await transferDownloadViaBridge(queued);
      return { mode: "bridge", ...res };
    }
  }
  if (nativeDirHandle) {
    const queued = await apiFetch("/api/downloads", {
      method: "POST",
      body: {
        report_id: report.id,
        filename: report.filename,
        destination_folder: "Downloads",
        duplicate_policy: "rename",
        require_approval: false,
      },
    });
    const res = await transferDownloadViaNativeFolder(queued);
    return { mode: "native_folder", ...res };
  }
  await downloadProtectedFile(
    `/api/reports/${encodeURIComponent(report.id)}/download`,
    report.filename
  );
  return { mode: "browser_fallback" };
}
