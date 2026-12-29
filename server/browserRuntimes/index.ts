import type { Browser, BrowserContext, Page } from "playwright-core";
import { getRuntimeConfig, type BrowserRuntimeMode } from "../runtimeConfig.ts";
import type { LibraryDiagnostics } from "../chromiumRuntime.ts";
import type { LocalBrowserDiagnostics } from "./localBrowserRuntime.ts";

export interface PreparedRuntimeInfo {
  mode: BrowserRuntimeMode;
  executablePath: string | null;
  diagnostics: LibraryDiagnostics | LocalBrowserDiagnostics;
}

export interface LaunchedBrowserResult {
  mode: BrowserRuntimeMode;
  browser: Browser;
  diagnostics: LibraryDiagnostics | LocalBrowserDiagnostics;
}

export interface PersistentContextResult {
  mode: BrowserRuntimeMode;
  context: BrowserContext;
  browser: Browser | null;
  page: Page;
  profileDir: string;
  diagnostics: LocalBrowserDiagnostics;
}

export interface ExternalCdpBrowserResult {
  mode: BrowserRuntimeMode;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  cdpUrl: string;
  diagnostics: LocalBrowserDiagnostics;
}

/**
 * Dynamically dispatches to either:
 * - Cloud runtime (@sparticuz/chromium) in CLOUD mode
 * - Local runtime (system Chrome / Edge / Playwright Chromium) in LOCAL mode
 *
 * Dynamic imports keep @sparticuz/chromium out of local Windows execution entirely.
 */
export async function prepareConfiguredBrowserRuntime(): Promise<PreparedRuntimeInfo> {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode === "cloud" || cfg.browserRuntime === "cloud_chromium") {
    const cloud = await import("../chromiumRuntime.ts");
    const prepared = await cloud.prepareChromiumRuntime();
    return {
      mode: "cloud_chromium",
      executablePath: prepared.executablePath,
      diagnostics: prepared.diagnostics,
    };
  }
  const local = await import("./localBrowserRuntime.ts");
  const prepared = await local.prepareLocalBrowserRuntime();
  return {
    mode: prepared.runtime,
    executablePath: prepared.executablePath,
    diagnostics: prepared.diagnostics,
  };
}

export async function launchConfiguredBrowser(timeoutMs = 30_000): Promise<LaunchedBrowserResult> {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode === "cloud" || cfg.browserRuntime === "cloud_chromium") {
    const cloud = await import("../chromiumRuntime.ts");
    const launched = await cloud.launchChromiumBrowser(timeoutMs);
    return {
      mode: "cloud_chromium",
      browser: launched.browser,
      diagnostics: launched.diagnostics,
    };
  }
  const local = await import("./localBrowserRuntime.ts");
  const launched = await local.launchLocalBrowser(timeoutMs);
  return {
    mode: launched.diagnostics.runtime,
    browser: launched.browser,
    diagnostics: launched.diagnostics,
  };
}

export async function launchPersistentConfiguredContext(options?: {
  profileDir?: string;
  timeoutMs?: number;
  headless?: boolean;
}): Promise<PersistentContextResult> {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode === "cloud" || cfg.browserRuntime === "cloud_chromium") {
    throw new Error("Persistent browser context is only available in LOCAL execution mode.");
  }
  const local = await import("./localBrowserRuntime.ts");
  const launched = await local.launchPersistentLocalContext(options);
  return {
    mode: launched.diagnostics.runtime,
    context: launched.context,
    browser: launched.browser,
    page: launched.page,
    profileDir: launched.profileDir,
    diagnostics: launched.diagnostics,
  };
}

export async function connectExternalConfiguredBrowser(options?: {
  cdpUrl?: string;
  timeoutMs?: number;
}): Promise<ExternalCdpBrowserResult> {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode === "cloud" || cfg.browserRuntime === "cloud_chromium") {
    throw new Error("External Edge CDP connection is only available in LOCAL execution mode.");
  }
  const local = await import("./localBrowserRuntime.ts");
  const connected = await local.connectLocalBrowserOverCdp(options);
  return {
    mode: connected.diagnostics.runtime,
    browser: connected.browser,
    context: connected.context,
    page: connected.page,
    cdpUrl: connected.cdpUrl,
    diagnostics: connected.diagnostics,
  };
}
