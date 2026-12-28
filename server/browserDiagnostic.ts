import {
  launchConfiguredBrowser,
  prepareConfiguredBrowserRuntime,
} from "./browserRuntimes/index.ts";
import type { LibraryDiagnostics } from "./chromiumRuntime.ts";
import type { LocalBrowserDiagnostics } from "./browserRuntimes/localBrowserRuntime.ts";
import { describeBrowserError, type BrowserRuntimeMode } from "./runtimeConfig.ts";
import type { Browser, Page } from "playwright-core";

export type { LibraryDiagnostics, LocalBrowserDiagnostics };

export interface BrowserDiagnosticResult {
  success: boolean;
  browserRuntime?: BrowserRuntimeMode;
  browserLaunched: boolean;
  browserVersion: string | null;
  navigationSuccessful: boolean;
  pageTitle: string | null;
  domReadSuccessful: boolean;
  clickSuccessful: boolean;
  screenshotSuccessful: boolean;
  screenshotBase64: string | null;
  elapsedMilliseconds: number;
  errorStage: string | null;
  errorMessage: string | null;
  libraryDiagnostics?: LibraryDiagnostics;
  localDiagnostics?: LocalBrowserDiagnostics;
}

const TOTAL_TIMEOUT_MS = 45_000;
const LAUNCH_TIMEOUT_MS = 30_000;
const NAV_TIMEOUT_MS = 15_000;
const ACTION_TIMEOUT_MS = 5_000;
const SCREENSHOT_TIMEOUT_MS = 10_000;

let activeRun = false;

export function isBrowserDiagnosticRunning(): boolean {
  return activeRun;
}

export async function runBrowserDiagnostic(): Promise<BrowserDiagnosticResult> {
  if (activeRun) {
    return {
      success: false,
      browserLaunched: false,
      browserVersion: null,
      navigationSuccessful: false,
      pageTitle: null,
      domReadSuccessful: false,
      clickSuccessful: false,
      screenshotSuccessful: false,
      screenshotBase64: null,
      elapsedMilliseconds: 0,
      errorStage: "concurrency",
      errorMessage: "A browser diagnostic run is already running.",
    };
  }

  activeRun = true;
  const startedAt = Date.now();
  const result: BrowserDiagnosticResult = {
    success: false,
    browserLaunched: false,
    browserVersion: null,
    navigationSuccessful: false,
    pageTitle: null,
    domReadSuccessful: false,
    clickSuccessful: false,
    screenshotSuccessful: false,
    screenshotBase64: null,
    elapsedMilliseconds: 0,
    errorStage: null,
    errorMessage: null,
  };

  let stage = "resolve_binary";
  let browser: Browser | null = null;
  let page: Page | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const execution = (async () => {
    stage = "prepare_shared_libraries";
    const runtime = await prepareConfiguredBrowserRuntime();
    result.browserRuntime = runtime.mode;
    if (runtime.mode === "cloud_chromium") {
      result.libraryDiagnostics = runtime.diagnostics as LibraryDiagnostics;
    } else {
      result.localDiagnostics = runtime.diagnostics as LocalBrowserDiagnostics;
    }

    stage = "launch_browser";
    const launched = await launchConfiguredBrowser(LAUNCH_TIMEOUT_MS);
    browser = launched.browser;
    result.browserRuntime = launched.mode;
    if (launched.mode === "cloud_chromium") {
      result.libraryDiagnostics = launched.diagnostics as LibraryDiagnostics;
    } else {
      result.localDiagnostics = launched.diagnostics as LocalBrowserDiagnostics;
    }
    result.browserLaunched = true;
    result.browserVersion = browser.version();

    stage = "create_page";
    page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

    stage = "navigate_example_com";
    await page.goto("https://example.com", {
      waitUntil: "domcontentloaded",
      timeout: NAV_TIMEOUT_MS,
    });
    result.navigationSuccessful = true;

    stage = "read_dom";
    const title = await page.title();
    const bodyText = await page.evaluate(() => document.body?.innerText || "");
    result.pageTitle = title;
    result.domReadSuccessful = Boolean(title.trim() && bodyText.trim());
    if (!result.domReadSuccessful) {
      throw new Error("Loaded https://example.com, but title or body text was empty.");
    }

    stage = "set_test_content";
    const safeTitle = title
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");

    await page.setContent(`
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <title>Playwright Diagnostic Test</title>
          <style>
            body {
              margin: 0;
              min-height: 100vh;
              display: flex;
              align-items: center;
              justify-content: center;
              background: #0a0a0f;
              color: #e5e7eb;
              font-family: system-ui, -apple-system, sans-serif;
            }
            .card {
              padding: 32px;
              border: 1px solid #334155;
              border-radius: 12px;
              background: #111827;
              text-align: center;
              min-width: 360px;
            }
            button {
              margin-top: 16px;
              padding: 10px 20px;
              border-radius: 8px;
              border: none;
              background: #00e5ff;
              color: #020617;
              font-weight: 700;
              cursor: pointer;
            }
            #diag-status {
              margin-top: 16px;
              font-family: monospace;
              color: #34d399;
            }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>Real Chromium Diagnostic</h1>
            <p>Origin check title: ${safeTitle}</p>
            <button id="diag-btn" type="button">Trigger DOM Click</button>
            <div id="diag-status">Status: waiting</div>
          </div>
          <script>
            document.getElementById("diag-btn").addEventListener("click", () => {
              document.getElementById("diag-status").textContent = "Status: clicked successfully";
              document.body.setAttribute("data-clicked", "true");
            });
          </script>
        </body>
      </html>
    `);

    stage = "click_button";
    await page.locator("#diag-btn").click({ timeout: ACTION_TIMEOUT_MS });

    stage = "verify_dom_change";
    const statusText = (
      await page.locator("#diag-status").innerText({ timeout: ACTION_TIMEOUT_MS })
    ).trim();
    const clickedAttr = await page.evaluate(() =>
      document.body.getAttribute("data-clicked")
    );
    if (statusText === "Status: clicked successfully" && clickedAttr === "true") {
      result.clickSuccessful = true;
    } else {
      throw new Error(
        `Button click did not produce expected DOM change (got status='${statusText}', attr='${clickedAttr}').`
      );
    }

    stage = "capture_screenshot";
    const pngBuffer = await page.screenshot({
      type: "png",
      fullPage: false,
      timeout: SCREENSHOT_TIMEOUT_MS,
    });
    if (!pngBuffer || pngBuffer.length === 0) {
      throw new Error("page.screenshot() returned an empty buffer.");
    }
    result.screenshotSuccessful = true;
    result.screenshotBase64 = pngBuffer.toString("base64");
    result.success = true;
  })();

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      reject(
        new Error(
          `Browser diagnostic exceeded total timeout of ${TOTAL_TIMEOUT_MS}ms at stage '${stage}'.`
        )
      );
    }, TOTAL_TIMEOUT_MS);
  });

  try {
    await Promise.race([execution, timeoutPromise]);
  } catch (err) {
    result.success = false;
    result.errorStage = stage;
    result.errorMessage = describeBrowserError(err, result.libraryDiagnostics);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (page) {
      try {
        await (page as Page).close();
      } catch {
        // Ignore teardown errors
      }
    }
    if (browser) {
      try {
        await (browser as Browser).close();
      } catch {
        // Ignore teardown errors
      }
    }
    result.elapsedMilliseconds = Date.now() - startedAt;
    activeRun = false;
  }

  return result;
}
