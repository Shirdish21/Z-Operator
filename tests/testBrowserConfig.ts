import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectInstalledLocalBrowsers,
  prepareLocalBrowserRuntime,
} from "../server/browserRuntimes/localBrowserRuntime.ts";
import {
  getRuntimeConfig,
  type BrowserRuntimeMode,
  type ExecutionMode,
} from "../server/runtimeConfig.ts";

export interface TestBrowserConfig {
  platform: NodeJS.Platform;
  arch: string;
  executionMode: ExecutionMode;
  browserRuntime: BrowserRuntimeMode;
  executablePath: string | null;
  channel: "msedge" | "chrome" | null;
  headless: boolean;
  persistentBrowser: boolean;
  supportsCloudChromium: boolean;
  envVars: Record<string, string | undefined>;
  notes: string[];
}

export const MANAGED_TEST_ENV_KEYS = [
  "ZOP_EXECUTION_MODE",
  "ZOP_BROWSER_RUNTIME",
  "ZOP_BROWSER_HEADLESS",
  "ZOP_PERSISTENT_BROWSER",
  "ZOP_BROWSER_USER_DATA_DIR",
  "ZOP_BROWSER_EXECUTABLE_PATH",
  "ZOP_BROWSER_CDP_ENABLED",
] as const;

export function snapshotEnv(keys: readonly string[] = MANAGED_TEST_ENV_KEYS): Map<string, string | undefined> {
  const prev = new Map<string, string | undefined>();
  for (const key of keys) {
    prev.set(key, process.env[key]);
  }
  return prev;
}

export function applyEnv(vars: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export function restoreEnv(snapshot: Map<string, string | undefined>): void {
  for (const [key, value] of snapshot.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export function createTempProfileDir(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const profileDir = path.join(root, "profile");
  fs.mkdirSync(profileDir, { recursive: true });
  return root;
}

/**
 * Removes a temporary directory cleanly, retrying briefly on Windows where
 * msedge.exe can hold short-lived file locks right after context.close()/kill().
 */
export async function removeDirSafely(targetDir: string, maxAttempts = 8): Promise<void> {
  if (!targetDir || !fs.existsSync(targetDir)) return;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const retryable = code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
      if (!retryable || attempt === maxAttempts) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
  if (lastErr) {
    const code = (lastErr as NodeJS.ErrnoException | undefined)?.code || "UNKNOWN";
    console.warn(`[test-cleanup] Warning: could not remove ${targetDir} (${code}): ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  }
}

function parseOptionalHeadless(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const v = raw.trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(v)) return false;
  if (["1", "true", "yes", "on"].includes(v)) return true;
  return defaultValue;
}

/**
 * Resolves the appropriate browser runtime configuration for Playwright regression tests:
 * - On Windows (`win32`): uses installed Microsoft Edge via `local_edge` (NEVER imports @sparticuz/chromium).
 * - On Linux (`linux`): preserves cloud Chromium (@sparticuz/chromium) dynamically.
 * - On macOS (`darwin`): uses installed Chrome or Edge without @sparticuz/chromium.
 *
 * Explicit caller/user env overrides (`ZOP_BROWSER_EXECUTABLE_PATH`, `ZOP_BROWSER_HEADLESS`,
 * `ZOP_BROWSER_RUNTIME`) are respected cleanly.
 */
export async function resolveTestBrowserConfig(options: {
  persistentBrowser: boolean;
  profileDir?: string;
  preferCloudOnLinux?: boolean;
  headlessDefault?: boolean;
}): Promise<TestBrowserConfig> {
  const platform = process.platform;
  const arch = process.arch;
  const headless = parseOptionalHeadless(
    process.env.ZOP_BROWSER_HEADLESS,
    options.headlessDefault ?? true
  );
  const explicitExecPath = (process.env.ZOP_BROWSER_EXECUTABLE_PATH || "").trim();
  const notes: string[] = [];

  if (explicitExecPath) {
    if (!fs.existsSync(explicitExecPath)) {
      throw new Error(
        `ZOP_BROWSER_EXECUTABLE_PATH was set for tests, but does not exist: ${explicitExecPath}`
      );
    }
    const requestedRuntime = (process.env.ZOP_BROWSER_RUNTIME || "").trim().toLowerCase();
    const browserRuntime: BrowserRuntimeMode =
      requestedRuntime === "local_edge" || requestedRuntime === "edge" || requestedRuntime === "msedge"
        ? "local_edge"
        : requestedRuntime === "local_chrome" || requestedRuntime === "chrome"
          ? "local_chrome"
          : platform === "win32" && /msedge\.exe$/i.test(explicitExecPath)
            ? "local_edge"
            : "local_chromium";
    notes.push(`Using explicit ZOP_BROWSER_EXECUTABLE_PATH override: ${explicitExecPath}`);
    return {
      platform,
      arch,
      executionMode: "local",
      browserRuntime,
      executablePath: path.resolve(explicitExecPath),
      channel: null,
      headless,
      persistentBrowser: options.persistentBrowser,
      supportsCloudChromium: platform === "linux",
      envVars: {
        ZOP_EXECUTION_MODE: "local",
        ZOP_BROWSER_RUNTIME: browserRuntime,
        ZOP_BROWSER_HEADLESS: headless ? "true" : "false",
        ZOP_PERSISTENT_BROWSER: options.persistentBrowser ? "true" : "false",
        ZOP_BROWSER_EXECUTABLE_PATH: path.resolve(explicitExecPath),
        ...(options.profileDir ? { ZOP_BROWSER_USER_DATA_DIR: path.resolve(options.profileDir) } : {}),
        ZOP_BROWSER_CDP_ENABLED: "false",
      },
      notes,
    };
  }

  if (platform === "win32") {
    const prev = snapshotEnv([
      "ZOP_EXECUTION_MODE",
      "ZOP_BROWSER_RUNTIME",
      "ZOP_BROWSER_EXECUTABLE_PATH",
      "ZOP_BROWSER_HEADLESS",
      "ZOP_PERSISTENT_BROWSER",
      "ZOP_BROWSER_USER_DATA_DIR",
    ]);
    try {
      applyEnv({
        ZOP_EXECUTION_MODE: "local",
        ZOP_BROWSER_RUNTIME: "local_edge",
        ZOP_BROWSER_EXECUTABLE_PATH: undefined,
        ZOP_BROWSER_HEADLESS: headless ? "true" : "false",
        ZOP_PERSISTENT_BROWSER: options.persistentBrowser ? "true" : "false",
        ...(options.profileDir ? { ZOP_BROWSER_USER_DATA_DIR: path.resolve(options.profileDir) } : {}),
      });
      const prepared = await prepareLocalBrowserRuntime();
      const candidates = detectInstalledLocalBrowsers();
      const edgeCandidate = candidates.find((c) => c.browser === "edge");
      if (!prepared.executablePath && prepared.channel !== "msedge") {
        throw new Error(
          `Microsoft Edge could not be resolved for Windows local_edge tests. Detected candidates: ${JSON.stringify(candidates)}`
        );
      }
      if (!edgeCandidate && prepared.channel === "msedge") {
        notes.push(
          "msedge.exe was not found in standard Program Files / LocalAppData paths; falling back to Playwright channel='msedge'."
        );
      } else if (edgeCandidate) {
        notes.push(`Detected installed Microsoft Edge binary: ${edgeCandidate.path}`);
      }
      notes.push("Skipped @sparticuz/chromium because it ships a Linux ELF binary.");

      return {
        platform,
        arch,
        executionMode: "local",
        browserRuntime: "local_edge",
        executablePath: prepared.executablePath,
        channel: prepared.channel,
        headless,
        persistentBrowser: options.persistentBrowser,
        supportsCloudChromium: false,
        envVars: {
          ZOP_EXECUTION_MODE: "local",
          ZOP_BROWSER_RUNTIME: "local_edge",
          ZOP_BROWSER_HEADLESS: headless ? "true" : "false",
          ZOP_PERSISTENT_BROWSER: options.persistentBrowser ? "true" : "false",
          ZOP_BROWSER_EXECUTABLE_PATH: prepared.executablePath ?? undefined,
          ...(options.profileDir ? { ZOP_BROWSER_USER_DATA_DIR: path.resolve(options.profileDir) } : {}),
          ZOP_BROWSER_CDP_ENABLED: "false",
        },
        notes,
      };
    } finally {
      restoreEnv(prev);
    }
  }

  if (platform === "linux") {
    // Dynamically import @sparticuz/chromium ONLY on Linux so Windows never touches it.
    const sparticuz = await import("@sparticuz/chromium");
    const execPath = await sparticuz.default.executablePath();
    if (!execPath || !fs.existsSync(execPath)) {
      throw new Error(
        `Linux @sparticuz/chromium executablePath was empty or missing: ${String(execPath)}`
      );
    }

    const useCloud = Boolean(options.preferCloudOnLinux) && !options.persistentBrowser;
    const executionMode: ExecutionMode = useCloud ? "cloud" : "local";
    const browserRuntime: BrowserRuntimeMode = useCloud ? "cloud_chromium" : "local_chromium";
    notes.push(
      useCloud
        ? `Using cloud_chromium (@sparticuz/chromium) on Linux: ${execPath}`
        : `Using local_chromium backed by @sparticuz/chromium on Linux: ${execPath}`
    );

    return {
      platform,
      arch,
      executionMode,
      browserRuntime,
      executablePath: execPath,
      channel: null,
      headless: true,
      persistentBrowser: options.persistentBrowser,
      supportsCloudChromium: true,
      envVars: {
        ZOP_EXECUTION_MODE: executionMode,
        ZOP_BROWSER_RUNTIME: browserRuntime,
        ZOP_BROWSER_HEADLESS: "true",
        ZOP_PERSISTENT_BROWSER: options.persistentBrowser ? "true" : "false",
        ZOP_BROWSER_EXECUTABLE_PATH: useCloud ? undefined : execPath,
        ...(options.profileDir ? { ZOP_BROWSER_USER_DATA_DIR: path.resolve(options.profileDir) } : {}),
        ZOP_BROWSER_CDP_ENABLED: "false",
      },
      notes,
    };
  }

  // macOS or other non-Linux, non-Windows platforms: detect installed Chrome/Edge cleanly.
  const candidates = detectInstalledLocalBrowsers();
  const preferred =
    candidates.find((c) => c.browser === "chrome") ||
    candidates.find((c) => c.browser === "edge") ||
    null;
  const browserRuntime: BrowserRuntimeMode =
    preferred?.browser === "edge"
      ? "local_edge"
      : preferred?.browser === "chrome"
        ? "local_chrome"
        : "local_chromium";
  notes.push(
    preferred
      ? `Detected installed ${preferred.browser} binary on ${platform}: ${preferred.path}`
      : `No system Chrome/Edge detected on ${platform}; falling back to Playwright-managed Chromium.`
  );

  return {
    platform,
    arch,
    executionMode: "local",
    browserRuntime,
    executablePath: preferred?.path ?? null,
    channel: preferred ? null : null,
    headless,
    persistentBrowser: options.persistentBrowser,
    supportsCloudChromium: false,
    envVars: {
      ZOP_EXECUTION_MODE: "local",
      ZOP_BROWSER_RUNTIME: browserRuntime,
      ZOP_BROWSER_HEADLESS: headless ? "true" : "false",
      ZOP_PERSISTENT_BROWSER: options.persistentBrowser ? "true" : "false",
      ZOP_BROWSER_EXECUTABLE_PATH: preferred?.path ?? undefined,
      ...(options.profileDir ? { ZOP_BROWSER_USER_DATA_DIR: path.resolve(options.profileDir) } : {}),
      ZOP_BROWSER_CDP_ENABLED: "false",
    },
    notes,
  };
}

export function getCdpLaunchArgs(options: {
  cdpPort: number;
  profileDir: string;
  headless: boolean;
}): string[] {
  const args = [
    `--remote-debugging-port=${options.cdpPort}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${path.resolve(options.profileDir)}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];
  if (options.headless) {
    args.push("--headless=new");
  }
  if (process.platform === "linux") {
    args.push("--no-sandbox", "--disable-dev-shm-usage");
  }
  args.push("about:blank");
  return args;
}

export function logTestBrowserDiagnostics(
  suiteName: string,
  config: TestBrowserConfig,
  profileDir?: string
): void {
  const effectiveCfg = getRuntimeConfig();
  console.log(
    `[test-config:${suiteName}]`,
    JSON.stringify({
      platform: config.platform,
      arch: config.arch,
      executionMode: effectiveCfg.executionMode,
      browserRuntime: effectiveCfg.browserRuntime,
      persistentBrowser: effectiveCfg.persistentBrowser,
      headless: effectiveCfg.browserHeadless,
      executablePath: config.executablePath,
      channel: config.channel,
      profileDir: profileDir ?? effectiveCfg.browserProfileDir,
      notes: config.notes,
    })
  );
}
