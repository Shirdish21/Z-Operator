import path from "node:path";

export type ExecutionMode = "cloud" | "local";
export type BrowserRuntimeMode =
  | "cloud_chromium"
  | "local_chrome"
  | "local_edge"
  | "local_chromium";

export interface RuntimeConfig {
  executionMode: ExecutionMode;
  browserRuntime: BrowserRuntimeMode;
  browserExecutablePath: string | null;
  browserHeadless: boolean;
  browserUserDataDir: string | null;
  localAgentEnabled: boolean;
  localAgentUrl: string;
  localAgentConfiguredToken: boolean;
  localAgentTimeoutMs: number;
  downloadBridgePort: number;
  host: string;
  port: number;
  platform: NodeJS.Platform;
  nodeVersion: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

export function resolveExecutionMode(): ExecutionMode {
  const raw = (process.env.ZOP_EXECUTION_MODE || "").trim().toLowerCase();
  if (raw === "local" || raw === "local_windows" || raw === "windows") {
    return "local";
  }
  return "cloud";
}

export function resolveBrowserRuntimeMode(mode: ExecutionMode = resolveExecutionMode()): BrowserRuntimeMode {
  const raw = (process.env.ZOP_BROWSER_RUNTIME || "").trim().toLowerCase();
  if (raw === "cloud_chromium" || raw === "sparticuz" || raw === "cloud") {
    return "cloud_chromium";
  }
  if (raw === "local_chrome" || raw === "chrome") {
    return "local_chrome";
  }
  if (raw === "local_edge" || raw === "edge" || raw === "msedge") {
    return "local_edge";
  }
  if (raw === "local_chromium" || raw === "chromium") {
    return "local_chromium";
  }
  if (mode === "local") {
    return process.platform === "win32" ? "local_edge" : "local_chrome";
  }
  return "cloud_chromium";
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveLocalAgentUrl(): string {
  const fallback = "http://127.0.0.1:47825";
  const candidate = (process.env.ZOP_LOCAL_AGENT_URL || "").trim().replace(/\/+$/, "");
  if (!candidate) return fallback;
  if (!isLoopbackUrl(candidate)) {
    throw new Error(
      "ZOP_LOCAL_AGENT_URL must point to a loopback address (127.0.0.1, localhost, or ::1) so local desktop control is never exposed externally."
    );
  }
  return candidate;
}

export function getRuntimeConfig(): RuntimeConfig {
  const executionMode = resolveExecutionMode();
  const browserRuntime = resolveBrowserRuntimeMode(executionMode);
  const rawExecPath = (process.env.ZOP_BROWSER_EXECUTABLE_PATH || "").trim();
  const rawUserDataDir = (process.env.ZOP_BROWSER_USER_DATA_DIR || "").trim();
  const defaultHeadless = executionMode === "cloud" ? true : true;
  const rawTimeout = Number(process.env.ZOP_LOCAL_AGENT_TIMEOUT_MS || 10_000);
  const localAgentTimeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(Math.max(rawTimeout, 1_000), 120_000)
    : 10_000;
  const rawBridgePort = Number(process.env.ZOP_DOWNLOAD_BRIDGE_PORT || 47821);
  const downloadBridgePort = Number.isFinite(rawBridgePort) && rawBridgePort > 0 && rawBridgePort < 65536
    ? Math.floor(rawBridgePort)
    : 47821;
  const rawPort = Number(process.env.PORT || 3000);
  const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort < 65536 ? Math.floor(rawPort) : 3000;
  const defaultHost = executionMode === "local" ? "127.0.0.1" : "0.0.0.0";
  const rawHost = (process.env.ZOP_HOST || "").trim();

  let localAgentUrl = "http://127.0.0.1:47825";
  try {
    localAgentUrl = resolveLocalAgentUrl();
  } catch {
    localAgentUrl = "http://127.0.0.1:47825";
  }

  return {
    executionMode,
    browserRuntime,
    browserExecutablePath: rawExecPath ? path.resolve(rawExecPath) : null,
    browserHeadless: parseBooleanEnv(process.env.ZOP_BROWSER_HEADLESS, defaultHeadless),
    browserUserDataDir: rawUserDataDir ? path.resolve(rawUserDataDir) : null,
    localAgentEnabled:
      executionMode === "local" && parseBooleanEnv(process.env.ZOP_LOCAL_AGENT_ENABLED, false),
    localAgentUrl,
    localAgentConfiguredToken: Boolean((process.env.ZOP_LOCAL_AGENT_TOKEN || "").trim()),
    localAgentTimeoutMs,
    downloadBridgePort,
    host: rawHost || defaultHost,
    port,
    platform: process.platform,
    nodeVersion: process.version,
  };
}

export function getBrowserUserAgent(config: RuntimeConfig = getRuntimeConfig()): string | undefined {
  if (config.browserRuntime === "cloud_chromium") {
    return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
  }
  // Let locally installed Chrome / Edge / Chromium advertise its real native User-Agent.
  return undefined;
}

export function describeBrowserError(
  err: unknown,
  diagnostics?: {
    al2023Extracted?: boolean;
    ldLibraryPathConfigured?: string;
    fallbackLibsActivated?: string[];
  }
): string {
  const raw = err instanceof Error ? err.message : String(err);
  const sharedLibMatch = raw.match(/error while loading shared libraries:\s*([^:\s]+)/i);
  if (sharedLibMatch) {
    const missingLib = sharedLibMatch[1];
    const libInfo = diagnostics
      ? ` [al2023Extracted=${diagnostics.al2023Extracted ?? false}, LD_LIBRARY_PATH=${diagnostics.ldLibraryPathConfigured || "<empty>"}, fallbackLibs=${diagnostics.fallbackLibsActivated?.join(",") || "none"}]`
      : "";
    return `Missing shared library '${missingLib}' required by Chromium.${libInfo} Raw error: ${raw}`;
  }
  if (/cannot open shared object file/i.test(raw)) {
    return `Missing shared library required by Chromium: ${raw}`;
  }
  if (/Chromium distribution 'chrome' is not found|Google Chrome/i.test(raw)) {
    return `Local Google Chrome was not found. Install Google Chrome, switch ZOP_BROWSER_RUNTIME=local_edge, or set ZOP_BROWSER_EXECUTABLE_PATH. Raw error: ${raw}`;
  }
  if (/Chromium distribution 'msedge' is not found|Microsoft Edge/i.test(raw)) {
    return `Local Microsoft Edge was not found. Install Microsoft Edge, switch ZOP_BROWSER_RUNTIME=local_chrome, or set ZOP_BROWSER_EXECUTABLE_PATH. Raw error: ${raw}`;
  }
  if (/Executable doesn't exist/i.test(raw)) {
    return `Browser executable was not found for local runtime. Install Chrome/Edge, run 'npx playwright-core install chromium', or set ZOP_BROWSER_EXECUTABLE_PATH. Raw error: ${raw}`;
  }
  if (/ENOENT/i.test(raw)) {
    return `Missing binary or file: ${raw}`;
  }
  if (/ENOMEM|out of memory|SIGKILL|Killed|Target page, context or browser has been closed/i.test(raw)) {
    return `Possible memory/OOM termination or unexpected browser exit: ${raw}`;
  }
  if (/Timeout|timed out/i.test(raw)) {
    return `Operation timed out: ${raw}`;
  }
  return raw;
}
