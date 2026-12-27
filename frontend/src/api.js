const AUTH_STORAGE_KEY = "zop_auth_token";

let authToken = typeof window !== "undefined" ? localStorage.getItem(AUTH_STORAGE_KEY) : null;

export function setAuthToken(token) {
  authToken = token || null;
  if (typeof window !== "undefined") {
    if (token) {
      try {
        localStorage.setItem(AUTH_STORAGE_KEY, token);
      } catch {
        // Ignore storage write failure
      }
    } else {
      try {
        localStorage.removeItem(AUTH_STORAGE_KEY);
      } catch {
        // Ignore storage removal failure
      }
    }
  }
}

export function getAuthToken() {
  if (!authToken && typeof window !== "undefined") {
    try {
      authToken = localStorage.getItem(AUTH_STORAGE_KEY);
    } catch {
      authToken = null;
    }
  }
  return authToken;
}

export function clearAuthToken() {
  setAuthToken(null);
}

export function getAuthHeaders(extra = {}) {
  const headers = { ...extra };
  const token = getAuthToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

const GATEWAY_STATUS_MESSAGES = {
  502: "The Z-Operator server is temporarily unreachable (502 Bad Gateway). It may be restarting — wait a moment and click Refresh.",
  503: "The Z-Operator server is temporarily unavailable (503 Service Unavailable). Please try again shortly.",
  504: "The Z-Operator server timed out while responding (504 Gateway Timeout). Please try again.",
};

export function formatReadableHttpError(status, text, contentType = "", endpoint = "") {
  const raw = String(text || "").trim();
  const looksLikeHtml =
    contentType.toLowerCase().includes("text/html") ||
    /^\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/i.test(raw);

  if (looksLikeHtml || !raw) {
    if (GATEWAY_STATUS_MESSAGES[status]) {
      return GATEWAY_STATUS_MESSAGES[status];
    }
    const titleMatch = raw.match(/<title[^>]*>([^<]+)<\/title>/i);
    const cleanedTitle = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : "";
    if (cleanedTitle) {
      return `Z-Operator backend error (${status}): ${cleanedTitle}`;
    }
    return `Z-Operator backend request${endpoint ? ` to ${endpoint}` : ""} failed (HTTP ${status}).`;
  }

  // Strip accidental tags if proxy returned partial HTML snippet
  const stripped = /<[a-z][\s\S]*>/i.test(raw)
    ? raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
    : raw;
  const maxLen = 280;
  return stripped.length > maxLen ? `${stripped.slice(0, maxLen)}…` : stripped;
}

export async function apiFetch(path, options = {}) {
  const headers = getAuthHeaders(options.headers || {});
  if (options.body && typeof options.body === "object" && !(options.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }
  let resp;
  try {
    resp = await fetch(path, {
      ...options,
      headers,
      body:
        options.body && typeof options.body === "object" && !(options.body instanceof FormData)
          ? JSON.stringify(options.body)
          : options.body,
    });
  } catch (netErr) {
    const err = new Error(
      `Could not reach the Z-Operator backend (${path}). Check your internet connection or wait if the server is restarting.`
    );
    err.status = 0;
    err.isNetworkError = true;
    err.endpoint = path;
    err.cause = netErr;
    throw err;
  }

  const contentType = resp.headers.get("content-type") || "";
  const text = await resp.text();
  let data = null;
  if (text && !contentType.toLowerCase().includes("text/html")) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!resp.ok) {
    const readable =
      data?.detail ||
      data?.errorMessage ||
      data?.error ||
      formatReadableHttpError(resp.status, text, contentType, path);
    const err = new Error(readable);
    err.status = resp.status;
    err.endpoint = path;
    err.data = data;
    throw err;
  }
  if (text && data === null && contentType.toLowerCase().includes("text/html")) {
    const err = new Error(
      `Z-Operator backend returned an unexpected HTML page instead of JSON for ${path}. The server may be restarting — click Refresh in a moment.`
    );
    err.status = resp.status;
    err.endpoint = path;
    throw err;
  }
  return data;
}

export async function downloadProtectedFile(path, fallbackFilename = "report") {
  let resp;
  try {
    resp = await fetch(path, {
      headers: getAuthHeaders(),
    });
  } catch (netErr) {
    const err = new Error(
      `Could not reach the Z-Operator backend to download "${fallbackFilename}".`
    );
    err.status = 0;
    err.endpoint = path;
    err.cause = netErr;
    throw err;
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
        // Fallback to readable formatter below
      }
    }
    if (!msg) {
      msg = formatReadableHttpError(resp.status, raw, contentType, path);
    }
    const err = new Error(msg);
    err.status = resp.status;
    err.endpoint = path;
    throw err;
  }
  const blob = await resp.blob();
  const disposition = resp.headers.get("content-disposition") || "";
  const match = disposition.match(/filename="?([^"]+)"?/i);
  const filename = match ? match[1] : fallbackFilename;

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
}

export async function fetchProtectedBlobUrl(path) {
  const resp = await fetch(path, {
    headers: getAuthHeaders(),
    cache: "no-store",
  });
  if (!resp.ok) {
    throw new Error(`Image fetch failed (${resp.status})`);
  }
  const blob = await resp.blob();
  return URL.createObjectURL(blob);
}

export function buildTaskWsUrl(taskId) {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws/tasks/${encodeURIComponent(taskId)}`;
}
