import fs from "node:fs";
import path from "node:path";
import { chromium as playwrightChromium, type Browser, type LaunchOptions } from "playwright-core";
import { getRuntimeConfig, type BrowserRuntimeMode } from "../runtimeConfig.ts";

export interface LocalBrowserDiagnostics {
  runtime: BrowserRuntimeMode;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  headless: boolean;
  channelUsed: string | null;
  executablePath: string | null;
  detectedCandidates: Array<{ browser: "chrome" | "edge"; path: string }>;
}

/**
 * Discovers system-installed Chrome or Edge binaries using OS environment variables
 * (never hardcoding user-specific absolute paths).
 */
export function detectInstalledLocalBrowsers(): Array<{ browser: "chrome" | "edge"; path: string }> {
  const candidates: Array<{ browser: "chrome" | "edge"; path: string }> = [];
  const pushIfExists = (browser: "chrome" | "edge", candidatePath: string | null | undefined) => {
    if (!candidatePath) return;
    const normalized = path.resolve(candidatePath);
    if (fs.existsSync(normalized) && !candidates.some((c) => c.path === normalized)) {
      candidates.push({ browser, path: normalized });
    }
  };

  if (process.platform === "win32") {
    const programFiles = process.env.PROGRAMFILES;
    const programFilesX86 = process.env["PROGRAMFILES(X86)"];
    const localAppData = process.env.LOCALAPPDATA;

    for (const root of [programFiles, programFilesX86, localAppData]) {
      if (!root) continue;
      pushIfExists("edge", path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
      pushIfExists("chrome", path.join(root, "Google", "Chrome", "Application", "chrome.exe"));
    }
  } else if (process.platform === "darwin") {
    pushIfExists("chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    pushIfExists("edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
  } else {
    pushIfExists("chrome", "/usr/bin/google-chrome");
    pushIfExists("chrome", "/usr/bin/chromium");
    pushIfExists("chrome", "/usr/bin/chromium-browser");
    pushIfExists("edge", "/usr/bin/microsoft-edge");
  }

  return candidates;
}

export async function prepareLocalBrowserRuntime(): Promise<{
  runtime: BrowserRuntimeMode;
  executablePath: string | null;
  channel: "chrome" | "msedge" | null;
  diagnostics: LocalBrowserDiagnostics;
}> {
  const cfg = getRuntimeConfig();
  const candidates = detectInstalledLocalBrowsers();

  let channel: "chrome" | "msedge" | null = null;
  let executablePath: string | null = null;

  if (cfg.browserExecutablePath) {
    if (!fs.existsSync(cfg.browserExecutablePath)) {
      throw new Error(
        `ZOP_BROWSER_EXECUTABLE_PATH does not exist: ${cfg.browserExecutablePath}`
      );
    }
    executablePath = cfg.browserExecutablePath;
  } else if (cfg.browserRuntime === "local_edge") {
    const foundEdge = candidates.find((c) => c.browser === "edge");
    if (foundEdge) executablePath = foundEdge.path;
    else channel = "msedge";
  } else if (cfg.browserRuntime === "local_chrome") {
    const foundChrome = candidates.find((c) => c.browser === "chrome");
    if (foundChrome) executablePath = foundChrome.path;
    else channel = "chrome";
  } else {
    // local_chromium: use Playwright-managed Chromium binary (no @sparticuz/chromium)
    executablePath = null;
    channel = null;
  }

  return {
    runtime: cfg.browserRuntime,
    executablePath,
    channel,
    diagnostics: {
      runtime: cfg.browserRuntime,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      headless: cfg.browserHeadless,
      channelUsed: channel,
      executablePath,
      detectedCandidates: candidates,
    },
  };
}

export async function launchLocalBrowser(timeoutMs = 30_000): Promise<{
  browser: Browser;
  diagnostics: LocalBrowserDiagnostics;
}> {
  const cfg = getRuntimeConfig();
  const prepared = await prepareLocalBrowserRuntime();

  const launchOptions: LaunchOptions = {
    headless: cfg.browserHeadless,
    timeout: timeoutMs,
    args: [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
    ],
  };

  if (prepared.executablePath) {
    launchOptions.executablePath = prepared.executablePath;
  } else if (prepared.channel) {
    launchOptions.channel = prepared.channel;
  }

  const browser = await playwrightChromium.launch(launchOptions);
  return {
    browser,
    diagnostics: prepared.diagnostics,
  };
}
