import fs from "node:fs";
import path from "node:path";
import {
  chromium as playwrightChromium,
  type Browser,
  type BrowserContext,
  type LaunchOptions,
  type Page,
} from "playwright-core";
import {
  getRuntimeConfig,
  isSystemDefaultBrowserProfile,
  resolveBrowserCdpUrl,
  type BrowserRuntimeMode,
} from "../runtimeConfig.ts";

export interface LocalBrowserDiagnostics {
  runtime: BrowserRuntimeMode;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  headless: boolean;
  channelUsed: string | null;
  executablePath: string | null;
  profileDir?: string | null;
  cdpUrl?: string | null;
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
      profileDir: cfg.persistentBrowser ? cfg.browserProfileDir : null,
      cdpUrl: cfg.browserCdpEnabled ? cfg.browserCdpUrl : null,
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
      ...(process.platform !== "win32" ? ["--disable-dev-shm-usage"] : []),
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

export async function launchPersistentLocalContext(options?: {
  profileDir?: string;
  timeoutMs?: number;
  headless?: boolean;
}): Promise<{
  context: BrowserContext;
  browser: Browser | null;
  page: Page;
  profileDir: string;
  diagnostics: LocalBrowserDiagnostics;
}> {
  const cfg = getRuntimeConfig();
  const prepared = await prepareLocalBrowserRuntime();
  const profileDir = path.resolve(options?.profileDir || cfg.browserProfileDir);

  if (isSystemDefaultBrowserProfile(profileDir)) {
    throw new Error(
      `Refusing to launch Z-Operator with your personal default browser profile (${profileDir}). Use a dedicated Z-Operator folder such as ${cfg.browserProfileDir}.`
    );
  }

  fs.mkdirSync(profileDir, { recursive: true });
  const headless = options?.headless ?? cfg.browserHeadless;
  const timeoutMs = options?.timeoutMs ?? 30_000;

  const launchArgs = [
    "--no-first-run",
    "--no-default-browser-check",
    ...(process.platform !== "win32" ? ["--disable-dev-shm-usage"] : []),
  ];

  const contextOptions: Parameters<typeof playwrightChromium.launchPersistentContext>[1] = {
    headless,
    timeout: timeoutMs,
    locale: "en-IN",
    ignoreHTTPSErrors: false,
    args: launchArgs,
    ...(headless ? { viewport: { width: 1280, height: 800 } } : { viewport: null }),
  };

  if (prepared.executablePath) {
    contextOptions.executablePath = prepared.executablePath;
  } else if (prepared.channel) {
    contextOptions.channel = prepared.channel;
  }

  let context: BrowserContext;
  try {
    context = await playwrightChromium.launchPersistentContext(profileDir, contextOptions);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    if (/ProcessSingleton|SingletonLock|user data directory is already in use|profile appears to be in use/i.test(raw)) {
      throw new Error(
        `The Z-Operator browser profile (${profileDir}) is already open in another Edge process. Close that Edge window or click Reconnect Browser / enable loopback CDP mode.`
      );
    }
    throw err;
  }

  const existingPages = context.pages().filter((p) => !p.isClosed());
  const page = existingPages[0] ?? (await context.newPage());

  return {
    context,
    browser: context.browser(),
    page,
    profileDir,
    diagnostics: {
      ...prepared.diagnostics,
      headless,
      profileDir,
    },
  };
}

export async function connectLocalBrowserOverCdp(options?: {
  cdpUrl?: string;
  timeoutMs?: number;
}): Promise<{
  browser: Browser;
  context: BrowserContext;
  page: Page;
  cdpUrl: string;
  diagnostics: LocalBrowserDiagnostics;
}> {
  const cdpUrl = resolveBrowserCdpUrl(options?.cdpUrl);
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const prepared = await prepareLocalBrowserRuntime();

  const browser = await playwrightChromium.connectOverCDP(cdpUrl, { timeout: timeoutMs });
  const existingContexts = browser.contexts();
  const context = existingContexts[0] ?? (await browser.newContext({ locale: "en-IN", ignoreHTTPSErrors: false }));
  const existingPages = context.pages().filter((p) => !p.isClosed());
  const page = existingPages[0] ?? (await context.newPage());

  return {
    browser,
    context,
    page,
    cdpUrl,
    diagnostics: {
      ...prepared.diagnostics,
      cdpUrl,
    },
  };
}
