import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRuntimeConfig, isLoopbackUrl, resolveBrowserCdpUrl } from "./runtimeConfig.ts";
import { detectInstalledLocalBrowsers } from "./browserRuntimes/localBrowserRuntime.ts";
import { probeLocalComputerAgent, probeLocalEdgeStatus } from "./localComputerAgent.ts";
import { listAllActiveBrowserSessionStats } from "./browserController.ts";
import type {
  BrowserDiagnosticsReport,
  EdgeCdpProbeResult,
  EdgeInstallationInfo,
  EdgeProfileInfo,
  TaskBrowserConnectionStatus,
  TaskBrowserType,
} from "./types.ts";

const EDGE_LOCK_FILES = [
  "lockfile",
  "SingletonLock",
  "SingletonCookie",
  "SingletonSocket",
];

export type BrowserRoutingStrategy =
  | "playwright_managed"
  | "personal_edge_cdp"
  | "dedicated_edge_persistent";

export interface BrowserRouteResolution {
  allowed: boolean;
  browser_type: TaskBrowserType;
  execution_mode: "cloud" | "local";
  strategy: BrowserRoutingStrategy | null;
  status: TaskBrowserConnectionStatus;
  cdp_url: string | null;
  profile_dir: string | null;
  profile_id: string | null;
  message: string;
  error: string | null;
  recovery_instructions: string[];
  can_use_dedicated_fallback: boolean;
  edge_installation?: EdgeInstallationInfo;
  edge_cdp?: EdgeCdpProbeResult;
  profiles?: EdgeProfileInfo[];
}

export function normalizeTaskBrowserType(raw: unknown): TaskBrowserType {
  if (raw === "my_edge") return "my_edge";
  return "managed";
}

/**
 * Returns the default OS Microsoft Edge User Data directory without touching or reading
 * any sensitive files (cookies, passwords, tokens, history).
 */
export function resolveDefaultEdgeUserDataDir(): string | null {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData) return null;
    return path.join(localAppData, "Microsoft", "Edge", "User Data");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Microsoft Edge");
  }
  return path.join(os.homedir(), ".config", "microsoft-edge");
}

/**
 * Detects installed Microsoft Edge and other local Chromium-family browsers.
 * Never reports a browser as "connected" merely because the executable exists.
 */
export function detectEdgeInstallation(): EdgeInstallationInfo {
  const candidates = detectInstalledLocalBrowsers();
  const edge = candidates.find((c) => c.browser === "edge") || null;
  return {
    installed: Boolean(edge),
    executable_path: edge ? edge.path : null,
    platform: process.platform,
    all_detected_browsers: candidates.map((c) => ({
      name: c.browser === "edge" ? "Microsoft Edge" : "Google Chrome",
      path: c.path,
    })),
  };
}

function detectLockFilesInDir(dirPath: string): string[] {
  const found: string[] = [];
  for (const name of EDGE_LOCK_FILES) {
    try {
      if (fs.existsSync(path.join(dirPath, name))) {
        found.push(name);
      }
    } catch {
      // Ignore permission errors when checking lock presence
    }
  }
  return found;
}

/**
 * Safely inspects Microsoft Edge profile display metadata (folder key + display name + lock status).
 * Strictly NEVER reads Cookies, Login Data, History, Web Data, Preferences tokens, or any credentials.
 */
export function inspectEdgeProfiles(userDataDirOverride?: string | null): {
  user_data_dir: string | null;
  profiles: EdgeProfileInfo[];
  any_locked: boolean;
} {
  const userDataDir = userDataDirOverride ?? resolveDefaultEdgeUserDataDir();
  if (!userDataDir || !fs.existsSync(userDataDir)) {
    return { user_data_dir: userDataDir, profiles: [], any_locked: false };
  }

  const rootLocks = detectLockFilesInDir(userDataDir);
  const profiles: EdgeProfileInfo[] = [];

  const localStatePath = path.join(userDataDir, "Local State");
  if (fs.existsSync(localStatePath)) {
    try {
      const raw = fs.readFileSync(localStatePath, "utf-8");
      const parsed = JSON.parse(raw) as {
        profile?: {
          info_cache?: Record<string, { name?: string; user_name?: string }>;
        };
      };
      const infoCache = parsed?.profile?.info_cache;
      if (infoCache && typeof infoCache === "object") {
        for (const [dirKey, meta] of Object.entries(infoCache)) {
          // Only keep safe profile identifier + display name (omit user_name/email from diagnostics payloads)
          if (!dirKey || dirKey.includes("..") || dirKey.includes("/") || dirKey.includes("\\")) {
            continue;
          }
          const dirPath = path.join(userDataDir, dirKey);
          const dirLocks = detectLockFilesInDir(dirPath);
          const allLocks = Array.from(new Set([...rootLocks, ...dirLocks]));
          const displayName =
            typeof meta?.name === "string" && meta.name.trim()
              ? meta.name.trim().slice(0, 80)
              : dirKey;
          profiles.push({
            id: dirKey,
            name: displayName,
            directory: dirKey,
            locked: allLocks.length > 0,
            lock_files: allLocks,
            is_default: dirKey === "Default",
          });
        }
      }
    } catch {
      // Malformed or unreadable Local State; fall back to checking Default directory only
    }
  }

  if (profiles.length === 0) {
    const defaultDir = path.join(userDataDir, "Default");
    if (fs.existsSync(defaultDir)) {
      const dirLocks = detectLockFilesInDir(defaultDir);
      const allLocks = Array.from(new Set([...rootLocks, ...dirLocks]));
      profiles.push({
        id: "Default",
        name: "Default",
        directory: "Default",
        locked: allLocks.length > 0,
        lock_files: allLocks,
        is_default: true,
      });
    }
  }

  profiles.sort((a, b) => {
    if (a.is_default && !b.is_default) return -1;
    if (!a.is_default && b.is_default) return 1;
    return a.name.localeCompare(b.name);
  });

  const anyLocked = rootLocks.length > 0 || profiles.some((p) => p.locked);
  return { user_data_dir: userDataDir, profiles, any_locked: anyLocked };
}

/**
 * Performs a real loopback-only HTTP probe against an Edge CDP endpoint (`GET /json/version`).
 * Strictly rejects non-loopback URLs to prevent SSRF or remote debugging exposure.
 * Never returns reachable=true unless a genuine CDP version payload responds.
 */
export async function probeEdgeCdpEndpoint(
  cdpUrlInput?: string | null,
  timeoutMs = 2_000
): Promise<EdgeCdpProbeResult> {
  const checkedAt = new Date().toISOString();
  let cdpUrl = "http://127.0.0.1:9222";
  try {
    cdpUrl = resolveBrowserCdpUrl(cdpUrlInput || undefined);
  } catch (err) {
    return {
      reachable: false,
      cdp_url: String(cdpUrlInput || cdpUrl),
      browser: null,
      protocol_version: null,
      user_agent: null,
      ws_endpoint_available: false,
      error: err instanceof Error ? err.message : "Invalid CDP URL.",
      checked_at: checkedAt,
    };
  }

  if (!isLoopbackUrl(cdpUrl)) {
    return {
      reachable: false,
      cdp_url: cdpUrl,
      browser: null,
      protocol_version: null,
      user_agent: null,
      ws_endpoint_available: false,
      error: "CDP endpoint must be a loopback address (127.0.0.1, localhost, or [::1]).",
      checked_at: checkedAt,
    };
  }

  const versionUrl = `${cdpUrl.replace(/\/+$/, "")}/json/version`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(400, Math.min(timeoutMs, 10_000)));
  try {
    const res = await fetch(versionUrl, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        reachable: false,
        cdp_url: cdpUrl,
        browser: null,
        protocol_version: null,
        user_agent: null,
        ws_endpoint_available: false,
        error: `CDP endpoint returned HTTP ${res.status}.`,
        checked_at: checkedAt,
      };
    }
    const payload = (await res.json()) as Record<string, unknown>;
    const browserName = typeof payload.Browser === "string" ? payload.Browser : null;
    const protocolVersion =
      typeof payload["Protocol-Version"] === "string" ? payload["Protocol-Version"] : null;
    const userAgent = typeof payload["User-Agent"] === "string" ? payload["User-Agent"] : null;
    const wsUrl =
      typeof payload.webSocketDebuggerUrl === "string" && payload.webSocketDebuggerUrl.trim()
        ? payload.webSocketDebuggerUrl.trim()
        : null;

    if (!browserName && !wsUrl) {
      return {
        reachable: false,
        cdp_url: cdpUrl,
        browser: null,
        protocol_version: null,
        user_agent: null,
        ws_endpoint_available: false,
        error: "Loopback endpoint responded, but did not return a valid Chromium/Edge CDP version payload.",
        checked_at: checkedAt,
      };
    }

    return {
      reachable: true,
      cdp_url: cdpUrl,
      browser: browserName,
      protocol_version: protocolVersion,
      user_agent: userAgent,
      ws_endpoint_available: Boolean(wsUrl),
      error: null,
      checked_at: checkedAt,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      reachable: false,
      cdp_url: cdpUrl,
      browser: null,
      protocol_version: null,
      user_agent: null,
      ws_endpoint_available: false,
      error: isAbort
        ? `Timed out probing Edge CDP endpoint at ${cdpUrl}.`
        : err instanceof Error
          ? err.message
          : "Unable to reach Edge CDP endpoint.",
      checked_at: checkedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function buildEdgeCdpRecoveryInstructions(cdpUrl: string): string[] {
  const portMatch = cdpUrl.match(/:(\d+)/);
  const port = portMatch ? portMatch[1] : "9222";
  if (process.platform === "win32") {
    return [
      `Run scripts\\launch-edge-cdp.bat to start Microsoft Edge with loopback debugging on port ${port}.`,
      `Or manually run: "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=${port} --remote-debugging-address=127.0.0.1 --user-data-dir="%LOCALAPPDATA%\\Z-Operator\\EdgeProfile"`,
      "Note: Newer Edge versions restrict --remote-debugging-port on the default User Data folder when Edge is already open. Close nothing forced — either use the companion launcher script with a dedicated persistent Edge profile or explicitly enable Dedicated Edge Profile fallback.",
    ];
  }
  return [
    "My Microsoft Edge personal integration requires Z-Operator running in Local Mode on a desktop machine with Microsoft Edge installed.",
    `Start Edge with loopback debugging enabled on 127.0.0.1:${port}, then click Check My Edge.`,
    "Alternatively, choose 'New Managed Browser' for isolated automated execution.",
  ];
}

/**
 * Resolves the exact browser execution route for a single task.
 * Guarantees ZERO silent switching between `my_edge` and `managed`.
 */
export async function resolveBrowserRoute(options: {
  requestedBrowserType: TaskBrowserType;
  useDedicatedFallback?: boolean;
  requestedProfileId?: string | null;
  cdpUrlOverride?: string | null;
  executionModeOverride?: "cloud" | "local";
}): Promise<BrowserRouteResolution> {
  const cfg = getRuntimeConfig();
  const executionMode = options.executionModeOverride ?? cfg.executionMode;
  const requestedType = normalizeTaskBrowserType(options.requestedBrowserType);

  if (requestedType === "managed") {
    return {
      allowed: true,
      browser_type: "managed",
      execution_mode: executionMode,
      strategy: "playwright_managed",
      status: "pending",
      cdp_url: null,
      profile_dir: null,
      profile_id: null,
      message:
        executionMode === "cloud"
          ? "Using New Managed Browser (isolated Cloud Chromium)."
          : "Using New Managed Browser (isolated Playwright browser session).",
      error: null,
      recovery_instructions: [],
      can_use_dedicated_fallback: false,
    };
  }

  // ---- Option A: My Microsoft Edge ----
  if (executionMode === "cloud") {
    const error =
      "My Microsoft Edge is unavailable in Cloud Mode. Switch to Z-Operator Local Mode on your computer with Microsoft Edge installed, or explicitly select New Managed Browser for this task.";
    return {
      allowed: false,
      browser_type: "my_edge",
      execution_mode: "cloud",
      strategy: null,
      status: "cloud_mode_blocked",
      cdp_url: null,
      profile_dir: null,
      profile_id: options.requestedProfileId ?? null,
      message: error,
      error,
      recovery_instructions: [
        "Run Z-Operator locally (`npm run dev:local` or `ZOP_EXECUTION_MODE=local`) on your Windows PC where Microsoft Edge is installed.",
        "Start Edge with loopback CDP enabled (`scripts\\launch-edge-cdp.bat`).",
        "If you want to run immediately in the cloud without your personal Edge profile, switch this task's selector to New Managed Browser.",
      ],
      can_use_dedicated_fallback: false,
    };
  }

  const edgeInstall = detectEdgeInstallation();
  const cdpUrl = options.cdpUrlOverride || cfg.browserCdpUrl;
  const cdpProbe = await probeEdgeCdpEndpoint(cdpUrl, 2_000);
  const profileInfo = inspectEdgeProfiles();
  const chosenProfileId =
    options.requestedProfileId ||
    profileInfo.profiles.find((p) => p.is_default)?.id ||
    profileInfo.profiles[0]?.id ||
    null;

  // 1) Preferred safe path: genuine reachable loopback CDP endpoint
  if (cdpProbe.reachable && cdpProbe.ws_endpoint_available) {
    return {
      allowed: true,
      browser_type: "my_edge",
      execution_mode: "local",
      strategy: "personal_edge_cdp",
      status: "attached_cdp",
      cdp_url: cdpProbe.cdp_url,
      profile_dir: null,
      profile_id: chosenProfileId,
      message: `Connected to Microsoft Edge over loopback CDP (${cdpProbe.browser || "Edge"} at ${cdpProbe.cdp_url}).`,
      error: null,
      recovery_instructions: [],
      can_use_dedicated_fallback: true,
      edge_installation: edgeInstall,
      edge_cdp: cdpProbe,
      profiles: profileInfo.profiles,
    };
  }

  // 2) Explicit user-opted dedicated persistent Edge profile fallback (only when Edge is installed or explicitly configured)
  if (options.useDedicatedFallback) {
    if (!edgeInstall.installed && !cfg.browserExecutablePath) {
      const error =
        "Microsoft Edge is not installed on this machine, so the dedicated Edge profile fallback cannot launch.";
      return {
        allowed: false,
        browser_type: "my_edge",
        execution_mode: "local",
        strategy: null,
        status: "unavailable",
        cdp_url: cdpProbe.cdp_url,
        profile_dir: null,
        profile_id: "zop-dedicated-edge",
        message: error,
        error,
        recovery_instructions: [
          "Install Microsoft Edge or configure ZOP_BROWSER_EXECUTABLE_PATH.",
          "Or explicitly select New Managed Browser for this task.",
        ],
        can_use_dedicated_fallback: false,
        edge_installation: edgeInstall,
        edge_cdp: cdpProbe,
        profiles: profileInfo.profiles,
      };
    }

    return {
      allowed: true,
      browser_type: "my_edge",
      execution_mode: "local",
      strategy: "dedicated_edge_persistent",
      status: "dedicated_fallback",
      cdp_url: null,
      profile_dir: cfg.browserProfileDir,
      profile_id: "zop-dedicated-edge",
      message:
        "Direct attachment to your active Edge profile is unavailable. Using Z-Operator's dedicated persistent Edge profile as explicitly requested (sign in manually once to persist sessions across tasks).",
      error: null,
      recovery_instructions: [],
      can_use_dedicated_fallback: true,
      edge_installation: edgeInstall,
      edge_cdp: cdpProbe,
      profiles: profileInfo.profiles,
    };
  }

  // 3) Honest refusal — NEVER force-open a locked profile, kill Edge, or silently switch browsers!
  const recovery = buildEdgeCdpRecoveryInstructions(cdpProbe.cdp_url);

  if (!edgeInstall.installed && !cfg.browserExecutablePath) {
    const error =
      "Microsoft Edge was not detected on this system, and no loopback Edge CDP endpoint is reachable.";
    return {
      allowed: false,
      browser_type: "my_edge",
      execution_mode: "local",
      strategy: null,
      status: "unavailable",
      cdp_url: cdpProbe.cdp_url,
      profile_dir: null,
      profile_id: chosenProfileId,
      message: error,
      error,
      recovery_instructions: [
        "Install Microsoft Edge on your Windows computer.",
        ...recovery,
      ],
      can_use_dedicated_fallback: false,
      edge_installation: edgeInstall,
      edge_cdp: cdpProbe,
      profiles: profileInfo.profiles,
    };
  }

  if (profileInfo.any_locked) {
    const lockedNames = profileInfo.profiles
      .filter((p) => p.locked)
      .map((p) => p.name)
      .slice(0, 3)
      .join(", ");
    const error = `Your Microsoft Edge profile${lockedNames ? ` (${lockedNames})` : ""} is currently locked by a running Edge instance, and no loopback CDP debugging endpoint is active at ${cdpProbe.cdp_url}. Z-Operator will not force access to a locked profile or terminate your browser.`;
    return {
      allowed: false,
      browser_type: "my_edge",
      execution_mode: "local",
      strategy: null,
      status: "profile_locked",
      cdp_url: cdpProbe.cdp_url,
      profile_dir: null,
      profile_id: chosenProfileId,
      message: error,
      error,
      recovery_instructions: [
        ...recovery,
        "Or enable 'Use dedicated persistent Edge profile if unavailable' to launch an isolated persistent Edge window where your logins stay saved between tasks.",
      ],
      can_use_dedicated_fallback: true,
      edge_installation: edgeInstall,
      edge_cdp: cdpProbe,
      profiles: profileInfo.profiles,
    };
  }

  const error = `Microsoft Edge is installed, but no active loopback CDP debugging session was detected at ${cdpProbe.cdp_url} (${cdpProbe.error || "unreachable"}).`;
  return {
    allowed: false,
    browser_type: "my_edge",
    execution_mode: "local",
    strategy: null,
    status: "unavailable",
    cdp_url: cdpProbe.cdp_url,
    profile_dir: null,
    profile_id: chosenProfileId,
    message: error,
    error,
    recovery_instructions: [
      ...recovery,
      "Or enable 'Use dedicated persistent Edge profile if unavailable' to launch a reusable persistent Edge window for Z-Operator tasks.",
    ],
    can_use_dedicated_fallback: true,
    edge_installation: edgeInstall,
    edge_cdp: cdpProbe,
    profiles: profileInfo.profiles,
  };
}

/**
 * Produces a complete, honest diagnostics report covering Edge installation, loopback CDP status,
 * safe profile lock metadata, Local Agent reachability, available browser modes, and session continuity.
 */
export async function getBrowserDiagnosticsReport(options?: {
  cdpUrlOverride?: string | null;
}): Promise<BrowserDiagnosticsReport> {
  const cfg = getRuntimeConfig();
  const checkedAt = new Date().toISOString();
  const edgeInstall = detectEdgeInstallation();
  const profileInfo = inspectEdgeProfiles();
  const cdpUrl = options?.cdpUrlOverride || cfg.browserCdpUrl;
  const cdpProbe =
    cfg.executionMode === "local"
      ? await probeEdgeCdpEndpoint(cdpUrl, 2_000)
      : {
          reachable: false,
          cdp_url: cdpUrl,
          browser: null,
          protocol_version: null,
          user_agent: null,
          ws_endpoint_available: false,
          error: "Personal Edge CDP checks are disabled in Cloud Mode.",
          checked_at: checkedAt,
        };

  let localAgentStatus = {
    enabled: cfg.localAgentEnabled,
    reachable: false,
    url: cfg.localAgentEnabled ? cfg.localAgentUrl : null,
    edge_detection_supported: false,
    error: null as string | null,
  };

  if (cfg.executionMode === "local" && cfg.localAgentEnabled) {
    try {
      const report = await probeLocalComputerAgent();
      const edgeProbe = report.reachable ? await probeLocalEdgeStatus() : null;
      localAgentStatus = {
        enabled: true,
        reachable: report.reachable,
        url: report.configured_url,
        edge_detection_supported: Boolean(edgeProbe?.ok),
        error: report.reachable ? null : report.message,
      };
    } catch (err) {
      localAgentStatus.error = err instanceof Error ? err.message : "Local Agent check failed.";
    }
  } else if (cfg.executionMode === "cloud") {
    localAgentStatus.error = "Local Computer Agent is unavailable in Cloud Mode.";
  }

  const sessionStats = listAllActiveBrowserSessionStats();
  const warnings: string[] = [];
  const recovery: string[] = [];

  if (cfg.executionMode === "cloud") {
    warnings.push(
      "Running in Cloud Mode: 'New Managed Browser' is active. 'My Microsoft Edge' requires Z-Operator Local Mode on your computer."
    );
    recovery.push(
      "To use My Microsoft Edge, run Z-Operator locally (`npm run dev:local` or `ZOP_EXECUTION_MODE=local`)."
    );
  } else {
    if (!edgeInstall.installed) {
      warnings.push("Microsoft Edge executable was not detected in standard OS locations.");
      recovery.push("Install Microsoft Edge or set ZOP_BROWSER_EXECUTABLE_PATH.");
    }
    if (!cdpProbe.reachable) {
      if (profileInfo.any_locked) {
        warnings.push(
          "An existing Microsoft Edge profile is locked while no loopback CDP endpoint is active. Z-Operator will not force access or close your browser."
        );
      } else {
        warnings.push(
          `Edge CDP endpoint (${cdpProbe.cdp_url}) is not reachable. Direct attachment to your active Edge session requires launching Edge with loopback debugging.`
        );
      }
      recovery.push(...buildEdgeCdpRecoveryInstructions(cdpProbe.cdp_url));
    }
  }

  const myEdgeReady =
    cfg.executionMode === "local" && cdpProbe.reachable && cdpProbe.ws_endpoint_available;
  const dedicatedFallbackReady =
    cfg.executionMode === "local" && (edgeInstall.installed || Boolean(cfg.browserExecutablePath));

  return {
    execution_mode: cfg.executionMode,
    platform: process.platform,
    configured_browser_runtime: cfg.browserRuntime,
    edge_installation: edgeInstall,
    edge_cdp: cdpProbe,
    profiles: profileInfo.profiles,
    profile_user_data_dir: cfg.executionMode === "local" ? profileInfo.user_data_dir : null,
    any_profile_locked: profileInfo.any_locked,
    local_agent: localAgentStatus,
    available_modes: {
      managed: true,
      my_edge: myEdgeReady,
      my_edge_dedicated_fallback: dedicatedFallbackReady,
    },
    automation_capabilities: {
      playwright_managed: true,
      cdp_attachment: myEdgeReady,
      persistent_profile_fallback: dedicatedFallbackReady,
      manual_takeover: true,
      screenshots: true,
      workspace_api_independent: true,
    },
    session_continuity: sessionStats,
    warnings,
    recovery_instructions: Array.from(new Set(recovery)),
    checked_at: checkedAt,
  };
}
