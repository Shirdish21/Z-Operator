#!/usr/bin/env node
/**
 * Z-Operator Local Download Bridge (Windows / macOS / Linux)
 *
 * Zero external dependencies — uses only Node.js built-ins.
 * Security model:
 *  - Binds strictly to 127.0.0.1 (never exposed to LAN or public internet).
 *  - Requires a random per-session pairing token on every mutating/config request.
 *  - Enforces explicit Origin allowlisting (no wildcard CORS on private endpoints).
 *  - Confines all writes strictly inside safe user folders (Downloads, Documents, Desktop).
 *  - Prevents path traversal, Windows reserved device names, and invalid filename chars.
 *  - Verifies SHA-256 checksum when provided by Z-Operator.
 *  - Supports duplicate handling: "rename" (default), "overwrite", or "skip".
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.ZOP_BRIDGE_PORT || 47821);
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB safety cap

const PAIRING_TOKEN =
  (process.env.ZOP_BRIDGE_TOKEN || "").trim() || crypto.randomBytes(24).toString("hex");

// Allowed browser origins (comma-separated via ZOP_ALLOWED_ORIGINS)
const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];
const EXTRA_ORIGINS = String(process.env.ZOP_ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const ALLOWED_ORIGINS = new Set([...DEFAULT_ALLOWED_ORIGINS, ...EXTRA_ORIGINS]);

const HOME_DIR = os.homedir();
const ALLOWED_ROOTS = {
  Downloads: path.resolve(HOME_DIR, "Downloads"),
  Documents: path.resolve(HOME_DIR, "Documents"),
  Desktop: path.resolve(HOME_DIR, "Desktop"),
};

// Optional extra folder / allowed origin passed via CLI or env
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--dir=")) {
    const custom = arg.slice(6).trim();
    if (custom) {
      ALLOWED_ROOTS.Custom = path.resolve(custom);
    }
  } else if (arg.startsWith("--allow-origin=")) {
    const o = arg.slice(15).trim().replace(/\/+$/, "");
    if (o) ALLOWED_ORIGINS.add(o);
  }
}
if (process.env.ZOP_CUSTOM_DIR) {
  ALLOWED_ROOTS.Custom = path.resolve(process.env.ZOP_CUSTOM_DIR.trim());
}

const WINDOWS_RESERVED = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

const ALLOWED_HTTPS_SUFFIXES = [
  ".run.app",
  ".aistudio.google.com",
  ".googleusercontent.com",
  ".web.app",
  ".firebaseapp.com",
];

function isOriginAllowed(origin) {
  if (!origin) return true; // Non-browser curl/local CLI check still requires pairing token
  const normalized = String(origin).trim().replace(/\/+$/, "");
  if (ALLOWED_ORIGINS.has(normalized)) return true;
  // Allow HTTPS preview/published origins only when user explicitly sends valid pairing token
  try {
    const u = new URL(normalized);
    if (
      u.protocol === "https:" &&
      ALLOWED_HTTPS_SUFFIXES.some((suffix) => u.hostname.endsWith(suffix))
    ) {
      return true;
    }
    if (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1")
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin, Access-Control-Request-Private-Network");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, X-Zop-Bridge-Token, X-Zop-Token, X-Zop-Filename, X-Zop-Folder, X-Zop-Duplicate, X-Zop-Duplicate-Policy, X-Zop-Sha256"
    );
    res.setHeader("Access-Control-Max-Age", "600");
    // Required by Chromium Private Network Access / Local Network Access when an HTTPS site talks to 127.0.0.1
    if (req.headers["access-control-request-private-network"] === "true") {
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
  }
}

function safeDecodeHeader(value, fallback) {
  try {
    return decodeURIComponent(String(value || fallback));
  } catch {
    return String(value || fallback);
  }
}

function timingSafeTokenMatch(provided) {
  const a = Buffer.from(String(provided || ""), "utf8");
  const b = Buffer.from(PAIRING_TOKEN, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function sanitizeFilename(rawName) {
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
  const safeBase = WINDOWS_RESERVED.has(base.toUpperCase()) ? `_${base}` : base;
  return `${safeBase.slice(0, Math.max(1, 180 - ext.length))}${ext}`;
}

function resolveSafeDestination(rawFolder) {
  const normalized = String(rawFolder || "Downloads")
    .replace(/\0/g, "")
    .replace(/\\/g, "/")
    .trim();
  const segments = normalized.split("/").filter(Boolean);
  const rootKey =
    Object.keys(ALLOWED_ROOTS).find(
      (k) => k.toLowerCase() === (segments[0] || "downloads").toLowerCase()
    ) || "Downloads";
  const baseDir = ALLOWED_ROOTS[rootKey];

  const subParts = [];
  for (const seg of segments.slice(1)) {
    const cleaned = seg.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").trim().replace(/[. ]+$/, "");
    if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..")) {
      throw new Error("Invalid destination subfolder segment.");
    }
    if (WINDOWS_RESERVED.has(cleaned.toUpperCase())) {
      throw new Error("Reserved Windows folder name is not allowed.");
    }
    subParts.push(cleaned.slice(0, 64));
    if (subParts.length >= 4) break;
  }

  const targetDir = path.resolve(baseDir, ...subParts);
  if (targetDir !== baseDir && !targetDir.startsWith(baseDir + path.sep)) {
    throw new Error("Destination path escaped allowed directory boundary.");
  }
  return { rootKey, baseDir, targetDir };
}

function resolveDuplicateTarget(targetDir, safeFilename, policy) {
  const candidate = path.resolve(targetDir, safeFilename);
  if (!candidate.startsWith(targetDir + path.sep)) {
    throw new Error("Filename escaped destination directory.");
  }

  if (!fs.existsSync(candidate)) {
    return { path: candidate, finalName: safeFilename, skipped: false };
  }

  if (policy === "skip") {
    return { path: candidate, finalName: safeFilename, skipped: true };
  }
  if (policy === "overwrite") {
    return { path: candidate, finalName: safeFilename, skipped: false };
  }

  // Default: rename -> "name (1).ext"
  const extIdx = safeFilename.lastIndexOf(".");
  const base = extIdx > 0 ? safeFilename.slice(0, extIdx) : safeFilename;
  const ext = extIdx > 0 ? safeFilename.slice(extIdx) : "";
  for (let i = 1; i <= 999; i++) {
    const nextName = `${base} (${i})${ext}`;
    const nextPath = path.resolve(targetDir, nextName);
    if (!nextPath.startsWith(targetDir + path.sep)) {
      throw new Error("Filename escaped destination directory.");
    }
    if (!fs.existsSync(nextPath)) {
      return { path: nextPath, finalName: nextName, skipped: false };
    }
  }
  throw new Error("Too many duplicate files with the same name.");
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  if (origin && !isOriginAllowed(origin)) {
    console.warn(
      `[Z-Operator Bridge] Rejected origin "${origin}". If this is your Z-Operator URL, restart with --allow-origin="${origin}"`
    );
    sendJson(res, 403, {
      error: `Origin "${origin}" is not allowed by the local companion. Restart with --allow-origin="${origin}".`,
    });
    return;
  }

  setCorsHeaders(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlPath = (req.url || "/").split("?")[0];

  // Minimal localhost browser check page (no paths or tokens leaked)
  if (req.method === "GET" && urlPath === "/") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
    res.end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Z-Operator Local Bridge</title>` +
        `<style>body{font-family:system-ui,sans-serif;background:#0a0a0a;color:#fff;padding:32px;max-width:560px;margin:auto;line-height:1.5}code{background:#262626;padding:2px 6px;border-radius:6px}h1{font-size:20px;margin:0 0 12px}.ok{color:#34d399;font-weight:600}</style>` +
        `</head><body><h1>Z-Operator Local Download Bridge</h1>` +
        `<p class="ok">Running on <code>http://${HOST}:${PORT}</code> (localhost only).</p>` +
        `<p>Copy the <strong>Pairing Token</strong> printed in your terminal window and paste it into <strong>Z-Operator &rarr; Downloads &rarr; Pairing Token</strong>.</p>` +
        `<p>If your browser blocks HTTPS pages from contacting localhost, allow <em>Local network access</em> for your Z-Operator tab or use <strong>Choose Local Folder</strong> inside Z-Operator (Chrome/Edge).</p>` +
        `</body></html>`
    );
    return;
  }

  // Unauthenticated minimal liveness check (leaks zero paths or secrets)
  if (req.method === "GET" && urlPath === "/health") {
    sendJson(res, 200, {
      ok: true,
      service: "z-operator-local-bridge",
      version: "1.1.0",
      platform: process.platform,
      port: PORT,
    });
    return;
  }

  // Every other route strictly requires the random local pairing token
  const token = req.headers["x-zop-bridge-token"] || req.headers["x-zop-token"];
  if (!timingSafeTokenMatch(token)) {
    sendJson(res, 401, {
      error: "Invalid or missing pairing token. Copy the exact token shown in the companion console window.",
    });
    return;
  }

  if (req.method === "GET" && urlPath === "/config") {
    sendJson(res, 200, {
      ok: true,
      version: "1.1.0",
      platform: process.platform,
      allowed_folders: Object.keys(ALLOWED_ROOTS),
      default_folder: "Downloads",
      duplicate_policies: ["rename", "overwrite", "skip"],
    });
    return;
  }

  if (req.method === "POST" && urlPath === "/transfer") {
    const rawFilename = safeDecodeHeader(req.headers["x-zop-filename"], "download");
    const rawFolder = safeDecodeHeader(req.headers["x-zop-folder"], "Downloads");
    const rawPolicy = String(
      req.headers["x-zop-duplicate-policy"] || req.headers["x-zop-duplicate"] || "rename"
    ).toLowerCase();
    const expectedSha = String(req.headers["x-zop-sha256"] || "").trim().toLowerCase();
    const policy = rawPolicy === "overwrite" || rawPolicy === "skip" ? rawPolicy : "rename";

    let destInfo;
    let target;
    try {
      const safeName = sanitizeFilename(rawFilename);
      destInfo = resolveSafeDestination(rawFolder);
      fs.mkdirSync(destInfo.targetDir, { recursive: true });
      target = resolveDuplicateTarget(destInfo.targetDir, safeName, policy);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid destination." });
      return;
    }

    if (target.skipped) {
      req.resume();
      sendJson(res, 200, {
        ok: true,
        status: "skipped",
        filename: target.finalName,
        folder: destInfo.rootKey,
        local_path: target.path,
        message: "Skipped because a file with the same name already exists.",
      });
      return;
    }

    const tempPath = `${target.path}.${crypto.randomUUID()}.part`;
    const hash = crypto.createHash("sha256");
    const out = fs.createWriteStream(tempPath);
    let totalBytes = 0;
    let aborted = false;

    const cleanupTemp = () => {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failure
      }
    };

    req.on("data", (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_UPLOAD_BYTES) {
        aborted = true;
        out.destroy();
        cleanupTemp();
        sendJson(res, 413, { error: "File exceeds 100 MB local bridge limit." });
        req.destroy();
        return;
      }
      hash.update(chunk);
      out.write(chunk);
    });

    req.on("error", () => {
      if (aborted) return;
      aborted = true;
      out.destroy();
      cleanupTemp();
      sendJson(res, 500, { error: "Transfer stream interrupted." });
    });

    req.on("end", () => {
      if (aborted) return;
      out.end(() => {
        const actualSha = hash.digest("hex");
        if (expectedSha && /^[0-9a-f]{64}$/.test(expectedSha) && actualSha !== expectedSha) {
          cleanupTemp();
          sendJson(res, 422, { error: "SHA-256 checksum mismatch. File discarded for safety." });
          return;
        }
        try {
          fs.renameSync(tempPath, target.path);
          console.log(`[Z-Operator Bridge] Saved ${target.finalName} (${totalBytes} bytes) -> ${target.path}`);
          sendJson(res, 200, {
            ok: true,
            status: "completed",
            filename: target.finalName,
            folder: destInfo.rootKey,
            local_path: target.path,
            size_bytes: totalBytes,
            sha256: actualSha,
          });
        } catch (err) {
          cleanupTemp();
          sendJson(res, 500, {
            error: err instanceof Error ? err.message : "Failed to save file on disk.",
          });
        }
      });
    });
    return;
  }

  sendJson(res, 404, { error: "Not found." });
});

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    console.error("=========================================================");
    console.error(`  ERROR: Port ${PORT} is already in use on ${HOST}.`);
    console.error("  Another Z-Operator Local Bridge window is probably already running.");
    console.error("  Close the other window, or start with a different ZOP_BRIDGE_PORT.");
    console.error("=========================================================");
  } else {
    console.error("[Z-Operator Bridge] Server error:", err?.message || err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log("=========================================================");
  console.log("  Z-Operator Local Download Bridge (Localhost Only)");
  console.log("=========================================================");
  console.log(`  Listening on : http://${HOST}:${PORT}`);
  console.log(`  Allowed dirs : ${Object.entries(ALLOWED_ROOTS).map(([k, v]) => `${k} (${v})`).join(", ")}`);
  console.log("");
  console.log("  PAIRING TOKEN (paste into Z-Operator > Downloads):");
  console.log(`  ${PAIRING_TOKEN}`);
  console.log("");
  console.log("  Browser check: open http://127.0.0.1:" + PORT + " to confirm it's alive.");
  console.log("  Custom origin: node z-operator-bridge.mjs --allow-origin=https://your-domain");
  console.log("  Security     : Never exposed to the public internet.");
  console.log("  Press Ctrl+C to stop.");
  console.log("=========================================================");
});
