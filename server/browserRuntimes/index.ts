import type { Browser } from "playwright-core";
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
