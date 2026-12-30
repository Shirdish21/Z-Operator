import { getRuntimeConfig, isLoopbackUrl } from "./runtimeConfig.ts";

export type LocalDesktopCapability =
  | "desktop_screenshot"
  | "mouse"
  | "keyboard"
  | "application_management"
  | "file_operations"
  | "media_controls";

export interface LocalAgentCapabilitiesStatus {
  desktop_screenshot: boolean;
  mouse: boolean;
  keyboard: boolean;
  application_management: boolean;
  file_operations: boolean;
  media_controls: boolean;
}

export interface LocalAgentStatusReport {
  enabled: boolean;
  configured_url: string;
  token_configured: boolean;
  reachable: boolean;
  status:
    | "disabled_in_cloud_mode"
    | "disabled"
    | "not_configured"
    | "offline"
    | "online"
    | "unauthorized"
    | "error";
  platform: string | null;
  agent_version: string | null;
  capabilities: LocalAgentCapabilitiesStatus;
  message: string;
}

// Strongly typed integration interfaces for upcoming Windows Python agent handlers.
export interface DesktopScreenshotRequest {
  monitor_index?: number;
  region?: { x: number; y: number; width: number; height: number };
  format?: "png" | "jpeg";
}

export interface DesktopScreenshotResponse {
  ok: boolean;
  mime_type?: string;
  width?: number;
  height?: number;
  image_base64?: string;
  error?: string;
}

export interface MouseActionRequest {
  action: "move" | "click" | "double_click" | "right_click" | "scroll" | "drag";
  x?: number;
  y?: number;
  to_x?: number;
  to_y?: number;
  delta_x?: number;
  delta_y?: number;
  button?: "left" | "right" | "middle";
}

export interface KeyboardActionRequest {
  action: "type_text" | "key_press" | "hotkey";
  text?: string;
  key?: string;
  keys?: string[];
}

export interface ApplicationActionRequest {
  action: "list" | "launch" | "focus" | "close";
  app_name?: string;
  window_title?: string;
  args?: string[];
}

export interface FileOperationRequest {
  action: "list" | "stat" | "move" | "copy" | "delete" | "mkdir";
  root: "Downloads" | "Documents" | "Desktop" | "Workspace";
  relative_path: string;
  destination_root?: "Downloads" | "Documents" | "Desktop" | "Workspace";
  destination_relative_path?: string;
}

export interface MediaControlRequest {
  action: "play_pause" | "next" | "previous" | "mute" | "volume_up" | "volume_down" | "set_volume";
  level?: number;
}

export interface LocalAgentActionResult {
  ok: boolean;
  implemented: boolean;
  status_code: number;
  data?: unknown;
  error?: string;
}

const DEFAULT_CAPABILITIES: LocalAgentCapabilitiesStatus = {
  desktop_screenshot: false,
  mouse: false,
  keyboard: false,
  application_management: false,
  file_operations: false,
  media_controls: false,
};

function buildHeaders(includeJson = true): Record<string, string> {
  const token = (process.env.ZOP_LOCAL_AGENT_TOKEN || "").trim();
  const headers: Record<string, string> = {};
  if (includeJson) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/**
 * Probes the optional loopback Python Windows Local Computer Agent without
 * ever simulating a successful connection or exposing credentials.
 */
export async function probeLocalComputerAgent(): Promise<LocalAgentStatusReport> {
  const cfg = getRuntimeConfig();

  if (cfg.executionMode === "cloud") {
    return {
      enabled: false,
      configured_url: cfg.localAgentUrl,
      token_configured: false,
      reachable: false,
      status: "disabled_in_cloud_mode",
      platform: null,
      agent_version: null,
      capabilities: { ...DEFAULT_CAPABILITIES },
      message: "Local Windows Computer Agent is disabled in CLOUD execution mode.",
    };
  }

  if (!cfg.localAgentEnabled) {
    return {
      enabled: false,
      configured_url: cfg.localAgentUrl,
      token_configured: cfg.localAgentConfiguredToken,
      reachable: false,
      status: "disabled",
      platform: null,
      agent_version: null,
      capabilities: { ...DEFAULT_CAPABILITIES },
      message:
        "Set ZOP_LOCAL_AGENT_ENABLED=true and start local_agent/start-windows.bat to connect the Windows Local Computer Agent.",
    };
  }

  if (!isLoopbackUrl(cfg.localAgentUrl)) {
    return {
      enabled: true,
      configured_url: cfg.localAgentUrl,
      token_configured: cfg.localAgentConfiguredToken,
      reachable: false,
      status: "not_configured",
      platform: null,
      agent_version: null,
      capabilities: { ...DEFAULT_CAPABILITIES },
      message: "Refusing to connect to a non-loopback local agent URL.",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(cfg.localAgentTimeoutMs, 4_000));
  try {
    const res = await fetch(`${cfg.localAgentUrl}/health`, {
      method: "GET",
      headers: buildHeaders(false),
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      return {
        enabled: true,
        configured_url: cfg.localAgentUrl,
        token_configured: cfg.localAgentConfiguredToken,
        reachable: true,
        status: "unauthorized",
        platform: null,
        agent_version: null,
        capabilities: { ...DEFAULT_CAPABILITIES },
        message: "Local Computer Agent rejected ZOP_LOCAL_AGENT_TOKEN.",
      };
    }
    if (!res.ok) {
      return {
        enabled: true,
        configured_url: cfg.localAgentUrl,
        token_configured: cfg.localAgentConfiguredToken,
        reachable: true,
        status: "error",
        platform: null,
        agent_version: null,
        capabilities: { ...DEFAULT_CAPABILITIES },
        message: `Local Computer Agent returned HTTP ${res.status}.`,
      };
    }
    const payload = (await res.json()) as {
      platform?: string;
      version?: string;
      capabilities?: Partial<LocalAgentCapabilitiesStatus>;
    };
    return {
      enabled: true,
      configured_url: cfg.localAgentUrl,
      token_configured: cfg.localAgentConfiguredToken,
      reachable: true,
      status: "online",
      platform: typeof payload.platform === "string" ? payload.platform : null,
      agent_version: typeof payload.version === "string" ? payload.version : null,
      capabilities: {
        desktop_screenshot: Boolean(payload.capabilities?.desktop_screenshot),
        mouse: Boolean(payload.capabilities?.mouse),
        keyboard: Boolean(payload.capabilities?.keyboard),
        application_management: Boolean(payload.capabilities?.application_management),
        file_operations: Boolean(payload.capabilities?.file_operations),
        media_controls: Boolean(payload.capabilities?.media_controls),
      },
      message: "Connected to local Python Computer Agent (individual desktop handlers may remain pending Windows implementation).",
    };
  } catch (err) {
    return {
      enabled: true,
      configured_url: cfg.localAgentUrl,
      token_configured: cfg.localAgentConfiguredToken,
      reachable: false,
      status: "offline",
      platform: null,
      agent_version: null,
      capabilities: { ...DEFAULT_CAPABILITIES },
      message:
        err instanceof Error && err.name === "AbortError"
          ? "Timed out connecting to Local Computer Agent."
          : "Local Computer Agent is offline. Start local_agent/start-windows.bat on Windows.",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Typed client dispatcher for local Windows desktop capabilities.
 * Always enforces local mode, loopback destination, and token authentication.
 * Never mocks success when an action is not implemented or offline.
 */
export async function invokeLocalComputerCapability(
  endpoint:
    | "/v1/desktop/screenshot"
    | "/v1/input/mouse"
    | "/v1/input/keyboard"
    | "/v1/apps/action"
    | "/v1/files/action"
    | "/v1/media/control",
  body:
    | DesktopScreenshotRequest
    | MouseActionRequest
    | KeyboardActionRequest
    | ApplicationActionRequest
    | FileOperationRequest
    | MediaControlRequest
): Promise<LocalAgentActionResult> {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode !== "local" || !cfg.localAgentEnabled) {
    return {
      ok: false,
      implemented: false,
      status_code: 503,
      error: "Local Windows Computer Agent is disabled in this execution mode.",
    };
  }
  if (!cfg.localAgentConfiguredToken) {
    return {
      ok: false,
      implemented: false,
      status_code: 401,
      error: "ZOP_LOCAL_AGENT_TOKEN is required before sending commands to the local agent.",
    };
  }
  if (!isLoopbackUrl(cfg.localAgentUrl)) {
    return {
      ok: false,
      implemented: false,
      status_code: 400,
      error: "Refusing to send local desktop commands to a non-loopback address.",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.localAgentTimeoutMs);
  try {
    const res = await fetch(`${cfg.localAgentUrl}${endpoint}`, {
      method: "POST",
      headers: buildHeaders(true),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (res.status === 501) {
      return {
        ok: false,
        implemented: false,
        status_code: 501,
        data: payload,
        error:
          (payload as { detail?: string })?.detail ||
          "This Windows desktop capability is not yet implemented.",
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        implemented: true,
        status_code: res.status,
        data: payload,
        error:
          (payload as { detail?: string })?.detail ||
          `Local agent returned HTTP ${res.status}.`,
      };
    }
    return {
      ok: true,
      implemented: true,
      status_code: res.status,
      data: payload,
    };
  } catch (err) {
    return {
      ok: false,
      implemented: false,
      status_code: 503,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeLocalEdgeStatus(cdpPort = 9222): Promise<{
  ok: boolean;
  data?: {
    platform: string;
    edge_installed: boolean;
    executable_path: string | null;
    edge_cdp: {
      reachable: boolean;
      cdp_url: string;
      browser?: string | null;
      protocol_version?: string | null;
      ws_endpoint_available?: boolean;
      error?: string | null;
    };
    profile_user_data_dir: string | null;
    profiles: Array<{
      id: string;
      name: string;
      directory: string;
      locked: boolean;
      lock_files: string[];
      is_default: boolean;
    }>;
    any_profile_locked: boolean;
  };
  error?: string;
}> {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode === "cloud" || !cfg.localAgentEnabled) {
    return { ok: false, error: "Local Computer Agent is disabled." };
  }
  if (!cfg.localAgentConfiguredToken || !isLoopbackUrl(cfg.localAgentUrl)) {
    return { ok: false, error: "Local Computer Agent token or loopback URL is not configured." };
  }
  const safePort = Number.isInteger(cdpPort) && cdpPort >= 1024 && cdpPort <= 65535 ? cdpPort : 9222;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(cfg.localAgentTimeoutMs, 4_000));
  try {
    const res = await fetch(`${cfg.localAgentUrl}/v1/browser/edge/status?cdp_port=${safePort}`, {
      method: "GET",
      headers: buildHeaders(false),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, error: `Local agent returned HTTP ${res.status}.` };
    }
    const payload = await res.json();
    return { ok: true, data: payload };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

