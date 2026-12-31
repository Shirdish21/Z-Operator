import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Frame, Locator, Page, Route } from "playwright-core";
import {
  connectExternalConfiguredBrowser,
  launchConfiguredBrowser,
  launchPersistentConfiguredContext,
} from "./browserRuntimes/index.ts";
import {
  getBrowserUserAgent,
  getRuntimeConfig,
  resolveBrowserCdpUrl,
} from "./runtimeConfig.ts";
import {
  classifyPageType,
  detectAccessBlockedPage,
  unwrapAndNormalizeUrl,
} from "./researchUtils.ts";
import { validateNavigationUrl } from "./urlSafety.ts";
import type {
  BlockingOverlaySignal,
  BrowserDialogRecord,
  OverlayDiagnosticRecord,
  TrackedBrowserDownload,
} from "./completionVerifier.ts";
import {
  DomRefMismatchError,
  normalizeComparableUrl,
  selectSafeFallbackCandidate,
  validateResolvedElement,
  type DomRefDebugEntry,
  type ExpectedTargetFingerprint,
  type ResolvedElementSnapshot,
} from "./domRefValidation.ts";
import {
  inferEditableTargetCandidate,
  type ElementBoundingRect,
  type ElementSourceLayer,
  type ObservedRegion,
  type ObservedRegionType,
} from "./elementIntelligence.ts";
import type {
  BrowserSessionInfo,
  BrowserTabInfo,
  TaskBrowserConnectionStatus,
  TaskBrowserType,
  TaskTabBinding,
} from "./types.ts";

export {
  DomRefMismatchError,
  type BlockingOverlaySignal,
  type DomRefDebugEntry,
  type ElementBoundingRect,
  type ElementSourceLayer,
  type ExpectedTargetFingerprint,
  type ObservedRegion,
  type ObservedRegionType,
  type OverlayDiagnosticRecord,
  type ResolvedElementSnapshot,
};

export interface InteractiveElement {
  ref: string;
  obsId?: string;
  tag: string;
  role: string;
  type: string;
  label: string;
  text: string;
  href?: string;
  name?: string;
  placeholder?: string;
  id?: string;
  dataTestId?: string;
  ariaLabel?: string;
  inFooter?: boolean;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  options?: string[];
  context?: string;
  rect?: ElementBoundingRect;
  regionId?: string;
  regionType?: ObservedRegionType;
  regionLabel?: string;
  framePath?: string;
  frameUrl?: string;
  inShadowDom?: boolean;
  contentEditable?: boolean;
  editable?: boolean;
  clickable?: boolean;
  ariaExpanded?: boolean | null;
  ariaChecked?: boolean | string | null;
  ariaSelected?: boolean | null;
  ariaHasPopup?: string | null;
  hasIconOnly?: boolean;
  nearbyContext?: string;
  sourceLayer?: ElementSourceLayer;
}

export interface PageObservation {
  url: string;
  title: string;
  observationId?: string;
  capturedAt?: string;
  footerElementsFiltered?: number;
  tabs: BrowserTabInfo[];
  visibleText: string;
  interactiveElements: InteractiveElement[];
  regions?: ObservedRegion[];
  inaccessibleFrames?: Array<{ url: string; reason: string }>;
  mutationCount?: number;
  shadowRootsInspected?: number;
  framesInspected?: number;
  accessibilitySummary?: string;
  focusedElementRef?: string | null;
  tables: Array<{
    headers: string[];
    rows: Array<Record<string, string>>;
    rowCount: number;
  }>;
  repeatedItems: Array<Record<string, string>>;
  paginationHints: Array<{ ref: string; text: string; href?: string }>;
  forms: Array<{
    id: string;
    action: string;
    method: string;
    fields: Array<{ ref: string; name: string; label: string; type: string; value: string }>;
  }>;
  authChallengeDetected: string | null;
  accessBlockedReason: string | null;
  lastHttpStatus: number | null;
  blockingOverlays: BlockingOverlaySignal[];
  overlayDiagnostics?: OverlayDiagnosticRecord[];
  paymentOrConfirmationDetected: string | null;
  permissionPromptDetected: string | null;
  statusSignals: string[];
  activeDialogs: BrowserDialogRecord[];
  canonicalUrl: string | null;
  metaTags: Record<string, string>;
  structuredData: Array<Record<string, unknown>>;
  priceHints: string[];
  pageType: "search_results" | "listing" | "detail" | "homepage" | "blocked" | "unknown";
  consoleErrors: string[];
  networkErrors: string[];
}

export type BrowserOwnershipMode =
  | "ephemeral_cloud"
  | "ephemeral_local"
  | "managed_persistent"
  | "external_cdp";

export class BrowserLockError extends Error {
  public readonly activeTaskId: string | null;
  public readonly sessionId: string;

  constructor(message: string, sessionId: string, activeTaskId: string | null) {
    super(message);
    this.name = "BrowserLockError";
    this.sessionId = sessionId;
    this.activeTaskId = activeTaskId;
  }
}

export interface ManagedBrowserSession {
  id: string;
  contextId: string;
  taskId: string | null;
  ownerId: string;
  browser: Browser | null;
  context: BrowserContext;
  pages: Page[];
  pageIds: WeakMap<Page, string>;
  pageById: Map<string, Page>;
  taskTabBindings: Map<string, TaskTabBinding>;
  tabLocks: Map<string, string>; // pageId -> taskId
  activePageIndex: number;
  status: BrowserSessionInfo["status"];
  ownership: BrowserOwnershipMode;
  browserType: TaskBrowserType;
  browserProfileId: string | null;
  browserConnectionStatus: TaskBrowserConnectionStatus;
  persistent: boolean;
  keepBrowserOpen: boolean;
  profileDir: string | null;
  cdpUrl: string | null;
  activeTaskId: string | null;
  lockAcquiredAt: string | null;
  lastError: string | null;
  disconnectedByUser: boolean;
  routeHandler?: (route: Route) => Promise<void>;
  browserVersion: string | null;
  createdAt: string;
  lastActivityAt: string;
  expiresAt: string;
  idleTtlMs: number;
  blockPrivateNetworks: boolean;
  appPort: number;
  visitedUrls: Set<string>;
  suppressAutoTrackCount: number;
  consoleErrors: string[];
  networkErrors: string[];
  lastHttpStatus: number | null;
  activeDialogs: BrowserDialogRecord[];
  trackedDownloads: TrackedBrowserDownload[];
  observationSeq: number;
  lastObservation: PageObservation | null;
  refDebugLogs: DomRefDebugEntry[];
  lastPreviewBuffer?: Buffer;
  lastPreviewAt?: number;
  previewInFlight?: Promise<Buffer> | null;
  ttlTimer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes default TTL
const HUMAN_PAUSE_GRACE_MS = 5 * 60 * 1000; // extra grace during manual takeover/auth before abandoned-session cleanup
const MAX_CONSOLE_ERRORS = 20;
const MAX_REF_DEBUG_LOGS = 100;
const sessions = new Map<string, ManagedBrowserSession>();
const persistentSessionByOwner = new Map<string, string>();
const ownerLifecycleLocks = new Map<string, Promise<unknown>>();
const attachedPages = new WeakSet<Page>();
const attachedContexts = new WeakSet<BrowserContext>();

async function withOwnerLock<T>(ownerId: string, fn: () => Promise<T>): Promise<T> {
  const prev = ownerLifecycleLocks.get(ownerId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate, () => gate);
  ownerLifecycleLocks.set(ownerId, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (ownerLifecycleLocks.get(ownerId) === chained) {
      ownerLifecycleLocks.delete(ownerId);
    }
  }
}

function isSessionAlive(session: ManagedBrowserSession): boolean {
  if (session.disconnectedByUser) return false;
  if (session.status === "closed" || session.status === "expired") return false;
  if (session.browser && !session.browser.isConnected()) return false;
  try {
    void session.context.pages();
    return true;
  } catch {
    return false;
  }
}

function ensurePageId(session: ManagedBrowserSession, page: Page): string {
  const existing = session.pageIds.get(page);
  if (existing) {
    if (!session.pageById.has(existing)) {
      session.pageById.set(existing, page);
    }
    return existing;
  }
  const pageId = crypto.randomUUID();
  session.pageIds.set(page, pageId);
  session.pageById.set(pageId, page);
  return pageId;
}

function syncSessionPages(session: ManagedBrowserSession): Page[] {
  try {
    const live = session.context.pages().filter((p) => !p.isClosed());
    for (const p of live) {
      if (!session.pages.includes(p)) {
        session.pages.push(p);
      }
      ensurePageId(session, p);
      attachPageListeners(session, p);
    }
    session.pages = session.pages.filter((p) => !p.isClosed());
    for (const [pageId, page] of Array.from(session.pageById.entries())) {
      if (page.isClosed()) {
        session.pageById.delete(pageId);
        session.tabLocks.delete(pageId);
        for (const [taskId, binding] of session.taskTabBindings.entries()) {
          if (binding.page_id === pageId && binding.status !== "closed") {
            binding.status = "closed";
            binding.updated_at = new Date().toISOString();
            session.taskTabBindings.set(taskId, binding);
          }
        }
      }
    }
    if (session.activePageIndex >= session.pages.length) {
      session.activePageIndex = Math.max(0, session.pages.length - 1);
    }
    return session.pages;
  } catch {
    session.pages = [];
    return [];
  }
}

export function getActivePageForSession(session: ManagedBrowserSession): Page {
  return getActivePage(session);
}

export function getTaskTabBinding(
  sessionId: string,
  taskId: string
): TaskTabBinding | null {
  const session = sessions.get(sessionId);
  if (!session) return null;
  const binding = session.taskTabBindings.get(taskId);
  if (!binding) return null;
  const page = session.pageById.get(binding.page_id);
  const isLive = Boolean(page && !page.isClosed());
  const tabIndex = isLive ? session.pages.indexOf(page!) : -1;
  return {
    ...binding,
    tab_index: tabIndex >= 0 ? tabIndex : binding.tab_index,
    url: isLive ? page!.url() : binding.url,
    status: isLive ? (session.tabLocks.get(binding.page_id) === taskId ? "active" : "idle") : "closed",
  };
}

export function findTaskTabBindingForOwner(
  ownerId: string,
  taskId: string
): { session: ManagedBrowserSession; binding: TaskTabBinding } | null {
  pruneDisconnectedSessions();
  for (const session of sessions.values()) {
    if (session.ownerId !== ownerId) continue;
    const binding = getTaskTabBinding(session.id, taskId);
    if (binding) return { session, binding };
  }
  return null;
}

export async function focusTaskTab(
  ownerId: string,
  taskId: string
): Promise<{ sessionId: string; binding: TaskTabBinding } | null> {
  const found = findTaskTabBindingForOwner(ownerId, taskId);
  if (!found) return null;
  const { session, binding } = found;
  const page = session.pageById.get(binding.page_id);
  if (!page || page.isClosed()) {
    return null;
  }
  syncSessionPages(session);
  const idx = session.pages.indexOf(page);
  if (idx >= 0) {
    session.activePageIndex = idx;
  }
  await page.bringToFront().catch(() => {});
  const title = await readTitleWithTimeout(page, 1200);
  const updated: TaskTabBinding = {
    ...binding,
    tab_index: session.activePageIndex,
    url: page.url(),
    title,
    updated_at: new Date().toISOString(),
  };
  session.taskTabBindings.set(taskId, updated);
  return { sessionId: session.id, binding: updated };
}

function recordDomRefDebug(
  session: ManagedBrowserSession,
  entry: DomRefDebugEntry,
  emitWarn = false
): void {
  session.refDebugLogs.push(entry);
  if (session.refDebugLogs.length > MAX_REF_DEBUG_LOGS) {
    session.refDebugLogs.shift();
  }
  if (emitWarn) {
    console.warn(
      "[ZOP-DOM-REF]",
      JSON.stringify({
        phase: entry.phase,
        ref: entry.ref,
        obsId: entry.obsId,
        currentObsId: entry.currentObsId,
        method: entry.resolutionMethod,
        fallbackUsed: entry.fallbackUsed,
        reason: entry.reason,
        expected: {
          tag: entry.expectedTarget.tag,
          role: entry.expectedTarget.role,
          label: entry.expectedTarget.label,
          text: entry.expectedTarget.text,
          href: entry.expectedTarget.href,
        },
        actual: entry.actualTarget
          ? {
              matchCount: entry.actualTarget.matchCount,
              visible: entry.actualTarget.visible,
              inFooter: entry.actualTarget.inFooter,
              obsId: entry.actualTarget.obsId,
              tag: entry.actualTarget.tag,
              role: entry.actualTarget.role,
              label: entry.actualTarget.label,
              text: entry.actualTarget.text,
              href: entry.actualTarget.href,
            }
          : null,
        outcomeVerified: entry.outcomeVerified,
        outcomeSignals: entry.outcomeSignals,
      })
    );
  }
}

export function getDomRefDebugLogs(session: ManagedBrowserSession): DomRefDebugEntry[] {
  return [...session.refDebugLogs];
}

function touchSession(session: ManagedBrowserSession, ttlMs?: number): void {
  session.lastActivityAt = new Date().toISOString();
  if (session.ttlTimer) {
    clearTimeout(session.ttlTimer);
    session.ttlTimer = undefined;
  }
  // Persistent Edge instances stay open for manual browsing until explicitly closed or app shutdown.
  if (session.persistent && session.keepBrowserOpen) {
    session.expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    return;
  }
  const baseTtl = ttlMs ?? session.idleTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const effectiveTtl =
    session.status === "manual_takeover" || session.status === "paused"
      ? baseTtl + HUMAN_PAUSE_GRACE_MS
      : baseTtl;
  session.expiresAt = new Date(Date.now() + effectiveTtl).toISOString();
  session.ttlTimer = setTimeout(() => {
    void closeBrowserSession(session.id, "expired");
  }, effectiveTtl);
}

function getActivePage(session: ManagedBrowserSession): Page {
  const validPages = syncSessionPages(session);
  if (validPages.length === 0) {
    throw new Error("No open browser tabs remain in this session.");
  }
  if (session.activePageIndex >= validPages.length) {
    session.activePageIndex = validPages.length - 1;
  }
  return validPages[session.activePageIndex];
}

export async function waitForPageSettle(
  session: ManagedBrowserSession,
  timeoutMs = 3_500,
  options?: {
    beforeUrl?: string;
    beforeTitle?: string;
    beforeTextLen?: number;
    expectNavigation?: boolean;
  }
): Promise<{ url: string; title: string; urlChanged: boolean }> {
  touchSession(session);
  const initialPage = getActivePage(session);
  const beforeUrl = options?.beforeUrl ?? "";
  const beforeComparable = beforeUrl ? normalizeComparableUrl(beforeUrl) : "";
  const expectNav = Boolean(options?.expectNavigation && beforeUrl);

  if (expectNav) {
    // After a form submit / search click / Enter press, the old page already satisfies
    // domcontentloaded — briefly watch for URL change or navigation commit before settling.
    const navWindowMs = Math.min(Math.max(timeoutMs * 0.45, 900), 2_200);
    const navDeadline = Date.now() + navWindowMs;
    while (Date.now() < navDeadline) {
      const active = getActivePage(session);
      if (active !== initialPage) break;
      const curUrl = active.url();
      if (curUrl && normalizeComparableUrl(curUrl) !== beforeComparable) {
        break;
      }
      if (
        typeof options?.beforeTextLen === "number" &&
        Math.abs(
          ((await active
            .evaluate(() => (document.body?.innerText || "").length)
            .catch(() => options.beforeTextLen!)) as number) - options.beforeTextLen
        ) >= 60
      ) {
        break;
      }
      await active.waitForTimeout(120).catch(() => {});
    }
  }

  const targetPage = getActivePage(session);
  await targetPage.waitForLoadState("domcontentloaded", { timeout: timeoutMs }).catch(() => {});
  await targetPage
    .waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 900) })
    .catch(() => {});
  await targetPage.waitForTimeout(100).catch(() => {});

  const currentPage = getActivePage(session);
  if (currentPage !== targetPage) {
    await currentPage.waitForLoadState("domcontentloaded", { timeout: timeoutMs }).catch(() => {});
    await currentPage
      .waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 800) })
      .catch(() => {});
  }
  const finalUrl = currentPage.url();
  const finalTitle = await currentPage.title().catch(() => "");
  const urlChanged = Boolean(
    beforeUrl &&
      (finalUrl !== beforeUrl || normalizeComparableUrl(finalUrl) !== beforeComparable)
  );
  return {
    url: finalUrl,
    title: finalTitle,
    urlChanged,
  };
}

function attachPageListeners(session: ManagedBrowserSession, page: Page): void {
  if (attachedPages.has(page)) return;
  attachedPages.add(page);
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      session.consoleErrors.push(msg.text().slice(0, 240));
      if (session.consoleErrors.length > MAX_CONSOLE_ERRORS) {
        session.consoleErrors.shift();
      }
    }
  });
  page.on("response", (res) => {
    try {
      const req = res.request();
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        session.lastHttpStatus = res.status();
      }
    } catch {
      // Ignore frame lookup races
    }
  });
  page.on("dialog", (dialog) => {
    session.activeDialogs.push({
      type: dialog.type(),
      message: dialog.message().slice(0, 400),
      timestamp: new Date().toISOString(),
    });
    if (session.activeDialogs.length > 10) {
      session.activeDialogs.shift();
    }
    void dialog.dismiss().catch(() => {});
  });
  page.on("download", (download) => {
    const dlEntry: TrackedBrowserDownload = {
      id: crypto.randomUUID(),
      url: download.url(),
      suggestedFilename: download.suggestedFilename() || "download",
      status: "in_progress",
      bytes: 0,
      filePath: null,
      error: null,
      timestamp: new Date().toISOString(),
    };
    session.trackedDownloads.push(dlEntry);
    if (session.trackedDownloads.length > 30) {
      session.trackedDownloads.shift();
    }
    void (async () => {
      try {
        const failure = await download.failure();
        if (failure) {
          dlEntry.status = "failed";
          dlEntry.error = failure;
          return;
        }
        const savedPath = await download.path();
        if (savedPath && fs.existsSync(savedPath)) {
          const st = fs.statSync(savedPath);
          dlEntry.filePath = savedPath;
          dlEntry.bytes = st.size;
          dlEntry.status = st.size > 0 ? "completed" : "failed";
          if (st.size <= 0) dlEntry.error = "Downloaded file is 0 bytes.";
        } else {
          dlEntry.status = "failed";
          dlEntry.error = "Download finished without a readable file path.";
        }
      } catch (err) {
        dlEntry.status = "failed";
        dlEntry.error = err instanceof Error ? err.message : String(err);
      }
    })();
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText || "failed";
    if (!failure.includes("ERR_ABORTED")) {
      session.networkErrors.push(`${req.method()} ${req.url().slice(0, 140)} -> ${failure}`);
      if (session.networkErrors.length > MAX_CONSOLE_ERRORS) {
        session.networkErrors.shift();
      }
    }
  });
  page.on("close", () => {
    session.pages = session.pages.filter((p) => p !== page && !p.isClosed());
    if (session.activePageIndex >= session.pages.length) {
      session.activePageIndex = Math.max(0, session.pages.length - 1);
    }
  });
}

const STREAMING_MEDIA_HOST_SUFFIXES = [
  ".googlevideo.com",
  ".ytimg.com",
  ".ggpht.com",
  ".vimeocdn.com",
];

function isTrustedStreamingMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return STREAMING_MEDIA_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

async function installSsrfRouteGuard(
  context: BrowserContext,
  blockPrivateNetworks: boolean,
  appPort: number
): Promise<(route: Route) => Promise<void>> {
  const handler = async (route: Route) => {
    try {
      const req = route.request();
      const reqUrl = req.url();
      if (
        reqUrl.startsWith("data:") ||
        reqUrl.startsWith("blob:") ||
        reqUrl === "about:blank"
      ) {
        await route.continue();
        return;
      }
      const resourceType = req.resourceType();
      // Never stall HTTPS adaptive video/audio streaming chunks (e.g. YouTube googlevideo.com)
      // with async DNS lookups during playback.
      if (
        (resourceType === "media" || resourceType === "image" || resourceType === "xhr" || resourceType === "fetch") &&
        isTrustedStreamingMediaUrl(reqUrl)
      ) {
        await route.continue();
        return;
      }
      if (resourceType === "document") {
        const check = await validateNavigationUrl(reqUrl, {
          blockPrivateNetworks,
          appPort,
          allowLocalDemo: true,
        });
        if (!check.allowed) {
          await route.abort("blockedbyclient");
          return;
        }
      } else if (blockPrivateNetworks) {
        try {
          const parsed = new URL(reqUrl);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            // Skip async DNS lookup on non-document media streams from external public hostnames
            // while still checking private/reserved IP literals & blocked metadata hosts synchronously.
            const host = parsed.hostname.toLowerCase();
            if (host === "metadata.google.internal" || host === "169.254.169.254" || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
              await route.abort("blockedbyclient");
              return;
            }
            if (resourceType === "media" && !/^\d+\.\d+\.\d+\.\d+$/.test(host) && !host.includes(":")) {
              await route.continue();
              return;
            }
            const check = await validateNavigationUrl(reqUrl, {
              blockPrivateNetworks,
              appPort,
              allowLocalDemo: true,
            });
            if (!check.allowed) {
              await route.abort("blockedbyclient");
              return;
            }
          }
        } catch {
          await route.abort("blockedbyclient");
          return;
        }
      }
      await route.continue();
    } catch {
      // Ignore route errors caused by a tab/context closing mid-request
    }
  };
  await context.route("**/*", handler);
  return handler;
}

function removeSessionFromRegistries(session: ManagedBrowserSession): void {
  if (session.ttlTimer) {
    clearTimeout(session.ttlTimer);
    session.ttlTimer = undefined;
  }
  sessions.delete(session.id);
  if (persistentSessionByOwner.get(session.ownerId) === session.id) {
    persistentSessionByOwner.delete(session.ownerId);
  }
}

function pruneDisconnectedSessions(): void {
  for (const [, session] of Array.from(sessions.entries())) {
    const alive = isSessionAlive(session);
    const hasOpenTabs = alive ? syncSessionPages(session).length > 0 : false;
    // Keep persistent session registered even briefly if alive with 0 tabs? Only remove when dead/closed.
    if (!alive || (!session.persistent && !hasOpenTabs)) {
      if (session.status !== "expired" && session.status !== "closed") {
        session.status = "closed";
      }
      removeSessionFromRegistries(session);
    }
  }
}

function wireSessionLifecycleEvents(session: ManagedBrowserSession): void {
  if (!attachedContexts.has(session.context)) {
    attachedContexts.add(session.context);
    session.context.on("page", (newPage) => {
      if (session.suppressAutoTrackCount > 0) return;
      if (!session.pages.includes(newPage)) {
        session.pages.push(newPage);
        attachPageListeners(session, newPage);
        session.activePageIndex = session.pages.length - 1;
      }
    });
    session.context.on("close", () => {
      if (!session.disconnectedByUser && session.status !== "expired") {
        session.lastError = "Browser context was closed or crashed.";
        session.status = "closed";
      }
      session.activeTaskId = null;
      session.lockAcquiredAt = null;
      session.taskId = null;
      removeSessionFromRegistries(session);
    });
  }

  if (session.browser) {
    session.browser.on("disconnected", () => {
      if (!session.disconnectedByUser && session.status !== "expired") {
        session.lastError =
          session.ownership === "external_cdp"
            ? "Disconnected from external Edge CDP endpoint."
            : "Browser process closed or crashed unexpectedly.";
        session.status = "closed";
      }
      session.activeTaskId = null;
      session.lockAcquiredAt = null;
      session.taskId = null;
      removeSessionFromRegistries(session);
    });
  }
}

function resetPerTaskBuffers(session: ManagedBrowserSession, nextTaskId: string | null): void {
  session.taskId = nextTaskId;
  session.activeTaskId = nextTaskId;
  session.lockAcquiredAt = nextTaskId ? new Date().toISOString() : null;
  session.status = nextTaskId ? "active" : "idle";
  session.visitedUrls.clear();
  session.consoleErrors = [];
  session.networkErrors = [];
  session.lastHttpStatus = null;
  session.activeDialogs = [];
  session.trackedDownloads = [];
  session.lastObservation = null;
  session.lastError = null;
  session.lastPreviewAt = 0;
}

export function getPersistentSessionForOwner(ownerId: string): ManagedBrowserSession | null {
  pruneDisconnectedSessions();
  const id = persistentSessionByOwner.get(ownerId);
  if (!id) return null;
  const session = sessions.get(id);
  if (!session || !isSessionAlive(session)) {
    persistentSessionByOwner.delete(ownerId);
    return null;
  }
  return session;
}

export async function createBrowserSession(options: {
  ownerId: string;
  taskId: string | null;
  blockPrivateNetworks?: boolean;
  appPort?: number;
  maxConcurrentSessions?: number;
  launchTimeoutMs?: number;
  sessionTtlMs?: number;
  forceEphemeral?: boolean;
  keepBrowserOpen?: boolean;
  reuseTaskTab?: boolean;
  preferredPageId?: string | null;
  allowConcurrentTabs?: boolean;
  browserType?: TaskBrowserType;
  browserProfileId?: string | null;
  cdpUrlOverride?: string | null;
  allowDedicatedFallback?: boolean;
}): Promise<ManagedBrowserSession> {
  const cfg = getRuntimeConfig();
  const requestedBrowserType: TaskBrowserType =
    options.browserType === "my_edge" ? "my_edge" : "managed";

  // Explicit per-task "My Microsoft Edge" routing (never silently falls back to Managed Browser)
  if (requestedBrowserType === "my_edge") {
    if (cfg.executionMode === "cloud") {
      throw new Error(
        "My Microsoft Edge is unavailable in Cloud Mode. Switch to Local Mode or explicitly choose New Managed Browser."
      );
    }

    return withOwnerLock(options.ownerId, async () => {
      pruneDisconnectedSessions();
      const blockPrivateNetworks = options.blockPrivateNetworks ?? true;
      const appPort = options.appPort ?? Number(process.env.PORT || 3000);
      const idleTtlMs = Math.max(options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS);

      const existing = getPersistentSessionForOwner(options.ownerId);
      const existingMatches =
        existing &&
        existing.browserType === "my_edge" &&
        (options.allowDedicatedFallback
          ? existing.ownership === "managed_persistent" || existing.ownership === "external_cdp"
          : existing.ownership === "external_cdp");

      if (existing && existingMatches) {
        if (
          !options.allowConcurrentTabs &&
          existing.activeTaskId &&
          existing.activeTaskId !== options.taskId
        ) {
          throw new BrowserLockError(
            `My Microsoft Edge is currently in use by task ${existing.activeTaskId.slice(0, 8)}. Wait for it to finish or cancel it before starting another task.`,
            existing.id,
            existing.activeTaskId
          );
        }

        const livePages = syncSessionPages(existing);
        let assignedPage: Page | null = null;
        let recoveredFromClosedTab = false;

        if (options.taskId && (options.reuseTaskTab || options.preferredPageId)) {
          const prevBinding = existing.taskTabBindings.get(options.taskId);
          const targetPageId = options.preferredPageId || prevBinding?.page_id || null;
          if (targetPageId) {
            const candidate = existing.pageById.get(targetPageId);
            if (candidate && !candidate.isClosed()) {
              const lockHolder = existing.tabLocks.get(targetPageId);
              if (lockHolder && lockHolder !== options.taskId) {
                throw new BrowserLockError(
                  `Tab ${targetPageId.slice(0, 8)} is currently locked by task ${lockHolder.slice(0, 8)}.`,
                  existing.id,
                  lockHolder
                );
              }
              assignedPage = candidate;
            } else {
              recoveredFromClosedTab = true;
            }
          }
        }

        if (!assignedPage) {
          if (options.taskId) {
            existing.suppressAutoTrackCount++;
            try {
              assignedPage = await existing.context.newPage();
            } finally {
              existing.suppressAutoTrackCount = Math.max(0, existing.suppressAutoTrackCount - 1);
            }
            existing.pages.push(assignedPage);
            ensurePageId(existing, assignedPage);
            attachPageListeners(existing, assignedPage);
          } else if (livePages.length === 0) {
            assignedPage = await existing.context.newPage();
            existing.pages = [assignedPage];
            ensurePageId(existing, assignedPage);
            attachPageListeners(existing, assignedPage);
          } else {
            assignedPage = livePages[existing.activePageIndex] || livePages[0];
          }
        }

        existing.activePageIndex = Math.max(0, existing.pages.indexOf(assignedPage));
        existing.blockPrivateNetworks = blockPrivateNetworks;
        existing.appPort = appPort;
        existing.idleTtlMs = idleTtlMs;
        resetPerTaskBuffers(existing, options.taskId);
        if (options.taskId) {
          const pageId = ensurePageId(existing, assignedPage);
          existing.tabLocks.set(pageId, options.taskId);
          existing.taskTabBindings.set(options.taskId, {
            task_id: options.taskId,
            session_id: existing.id,
            browser_context_id: existing.contextId,
            page_id: pageId,
            tab_index: existing.activePageIndex,
            url: assignedPage.url(),
            title: await readTitleWithTimeout(assignedPage, 800),
            status: recoveredFromClosedTab ? "recovered" : "active",
            recovered_from_closed_tab: recoveredFromClosedTab || undefined,
            updated_at: new Date().toISOString(),
          });
        }
        touchSession(existing);
        return existing;
      }

      let browser: Browser | null = null;
      let context: BrowserContext;
      let page: Page;
      let ownership: BrowserOwnershipMode;
      let profileDir: string | null = null;
      let cdpUrl: string | null = null;
      let routeHandler: ((route: Route) => Promise<void>) | undefined;
      let connectionStatus: TaskBrowserConnectionStatus = "attached_cdp";

      if (!options.allowDedicatedFallback) {
        const connected = await connectExternalConfiguredBrowser({
          cdpUrl: options.cdpUrlOverride || cfg.browserCdpUrl,
          timeoutMs: options.launchTimeoutMs ?? 15_000,
        });
        browser = connected.browser;
        context = connected.context;
        page = connected.page;
        ownership = "external_cdp";
        cdpUrl = connected.cdpUrl;
        connectionStatus = "attached_cdp";
      } else {
        const launched = await launchPersistentConfiguredContext({
          profileDir: cfg.browserProfileDir,
          timeoutMs: options.launchTimeoutMs ?? 30_000,
        });
        browser = launched.browser;
        context = launched.context;
        page = launched.page;
        ownership = "managed_persistent";
        profileDir = launched.profileDir;
        connectionStatus = "dedicated_fallback";
      }

      try {
        routeHandler = await installSsrfRouteGuard(context, blockPrivateNetworks, appPort);
      } catch (setupErr) {
        if (ownership === "managed_persistent") {
          await context.close().catch(() => {});
        } else if (browser) {
          await browser.close().catch(() => {});
        }
        throw setupErr;
      }

      const id = crypto.randomUUID();
      const contextId = crypto.randomUUID();
      const now = new Date().toISOString();
      const existingPages = context.pages().filter((p) => !p.isClosed());
      const trackedPages = existingPages.length > 0 ? existingPages : [page];
      let activePage = page;
      if (ownership === "external_cdp" && options.taskId) {
        try {
          activePage = await context.newPage();
          trackedPages.push(activePage);
        } catch {
          activePage = page;
        }
      }

      const session: ManagedBrowserSession = {
        id,
        contextId,
        taskId: options.taskId,
        ownerId: options.ownerId,
        browser,
        context,
        pages: trackedPages,
        pageIds: new WeakMap<Page, string>(),
        pageById: new Map<string, Page>(),
        taskTabBindings: new Map<string, TaskTabBinding>(),
        tabLocks: new Map<string, string>(),
        activePageIndex: Math.max(0, trackedPages.indexOf(activePage)),
        status: options.taskId ? "active" : "idle",
        ownership,
        browserType: "my_edge",
        browserProfileId:
          options.browserProfileId ??
          (connectionStatus === "dedicated_fallback" ? "zop-dedicated-edge" : null),
        browserConnectionStatus: connectionStatus,
        persistent: true,
        keepBrowserOpen: true,
        profileDir,
        cdpUrl,
        activeTaskId: options.taskId,
        lockAcquiredAt: options.taskId ? now : null,
        lastError: null,
        disconnectedByUser: false,
        routeHandler,
        browserVersion: browser
          ? browser.version()
          : "Microsoft Edge (persistent dedicated profile)",
        createdAt: now,
        lastActivityAt: now,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        idleTtlMs,
        blockPrivateNetworks,
        appPort,
        visitedUrls: new Set<string>(),
        suppressAutoTrackCount: 0,
        consoleErrors: [],
        networkErrors: [],
        lastHttpStatus: null,
        activeDialogs: [],
        trackedDownloads: [],
        observationSeq: 0,
        lastObservation: null,
        refDebugLogs: [],
        previewInFlight: null,
      };

      for (const p of trackedPages) {
        ensurePageId(session, p);
        attachPageListeners(session, p);
      }
      if (options.taskId) {
        const assignedPageId = ensurePageId(session, activePage);
        session.tabLocks.set(assignedPageId, options.taskId);
        session.taskTabBindings.set(options.taskId, {
          task_id: options.taskId,
          session_id: id,
          browser_context_id: contextId,
          page_id: assignedPageId,
          tab_index: session.activePageIndex,
          url: activePage.url(),
          title: "",
          status: "active",
          updated_at: now,
        });
      }
      wireSessionLifecycleEvents(session);
      touchSession(session);
      sessions.set(id, session);
      persistentSessionByOwner.set(options.ownerId, id);
      return session;
    });
  }

  // ---- Option B: New Managed Browser (isolated Playwright session; never hijacks personal Edge CDP) ----
  const usePersistent =
    cfg.executionMode === "local" && cfg.persistentBrowser && !options.forceEphemeral;

  if (usePersistent) {
    return withOwnerLock(options.ownerId, async () => {
      pruneDisconnectedSessions();
      const blockPrivateNetworks = options.blockPrivateNetworks ?? true;
      const appPort = options.appPort ?? Number(process.env.PORT || 3000);
      const idleTtlMs = Math.max(options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS);

      const existingRaw = getPersistentSessionForOwner(options.ownerId);
      const existing =
        existingRaw && existingRaw.browserType === "managed" && existingRaw.ownership !== "external_cdp"
          ? existingRaw
          : null;
      if (existing) {
        // Default strict single-active-task lock unless explicitly running concurrent tasks in separate tabs
        if (
          !options.allowConcurrentTabs &&
          existing.activeTaskId &&
          existing.activeTaskId !== options.taskId
        ) {
          throw new BrowserLockError(
            `The persistent Edge browser is currently in use by task ${existing.activeTaskId.slice(0, 8)}. Wait for it to finish or cancel it before starting another task.`,
            existing.id,
            existing.activeTaskId
          );
        }

        const livePages = syncSessionPages(existing);
        let assignedPage: Page | null = null;
        let recoveredFromClosedTab = false;

        // Reopen / continue existing task -> try to reuse its original tab first
        if (options.taskId && (options.reuseTaskTab || options.preferredPageId)) {
          const prevBinding = existing.taskTabBindings.get(options.taskId);
          const targetPageId = options.preferredPageId || prevBinding?.page_id || null;
          if (targetPageId) {
            const candidate = existing.pageById.get(targetPageId);
            if (candidate && !candidate.isClosed()) {
              const lockHolder = existing.tabLocks.get(targetPageId);
              if (lockHolder && lockHolder !== options.taskId) {
                throw new BrowserLockError(
                  `Tab ${targetPageId.slice(0, 8)} is currently locked by task ${lockHolder.slice(0, 8)}.`,
                  existing.id,
                  lockHolder
                );
              }
              assignedPage = candidate;
            } else {
              recoveredFromClosedTab = true;
            }
          }
        }

        // New task (or closed-tab recovery) -> ALWAYS open a fresh tab inside the persistent Edge context
        // so previously open tabs remain untouched!
        if (!assignedPage) {
          if (options.taskId) {
            existing.suppressAutoTrackCount++;
            try {
              assignedPage = await existing.context.newPage();
            } finally {
              existing.suppressAutoTrackCount = Math.max(0, existing.suppressAutoTrackCount - 1);
            }
            existing.pages.push(assignedPage);
            ensurePageId(existing, assignedPage);
            attachPageListeners(existing, assignedPage);
          } else if (livePages.length === 0) {
            assignedPage = await existing.context.newPage();
            existing.pages = [assignedPage];
            ensurePageId(existing, assignedPage);
            attachPageListeners(existing, assignedPage);
          } else {
            assignedPage = livePages[existing.activePageIndex] || livePages[0];
          }
        }

        existing.activePageIndex = Math.max(0, existing.pages.indexOf(assignedPage));
        existing.blockPrivateNetworks = blockPrivateNetworks;
        existing.appPort = appPort;
        existing.idleTtlMs = idleTtlMs;
        if (typeof options.keepBrowserOpen === "boolean") {
          existing.keepBrowserOpen = options.keepBrowserOpen;
        }
        resetPerTaskBuffers(existing, options.taskId);
        if (options.taskId) {
          const pageId = ensurePageId(existing, assignedPage);
          existing.tabLocks.set(pageId, options.taskId);
          existing.taskTabBindings.set(options.taskId, {
            task_id: options.taskId,
            session_id: existing.id,
            browser_context_id: existing.contextId,
            page_id: pageId,
            tab_index: existing.activePageIndex,
            url: assignedPage.url(),
            title: await readTitleWithTimeout(assignedPage, 800),
            status: recoveredFromClosedTab ? "recovered" : "active",
            recovered_from_closed_tab: recoveredFromClosedTab || undefined,
            updated_at: new Date().toISOString(),
          });
        }
        touchSession(existing);
        return existing;
      }

      // No live persistent session exists — launch dedicated Edge profile (or attach via loopback CDP if explicitly enabled)
      let browser: Browser | null = null;
      let context: BrowserContext;
      let page: Page;
      let ownership: BrowserOwnershipMode;
      let profileDir: string | null = null;
      let cdpUrl: string | null = null;
      let routeHandler: ((route: Route) => Promise<void>) | undefined;

      if (cfg.browserCdpEnabled && requestedBrowserType !== "managed") {
        const connected = await connectExternalConfiguredBrowser({
          cdpUrl: cfg.browserCdpUrl,
          timeoutMs: options.launchTimeoutMs ?? 15_000,
        });
        browser = connected.browser;
        context = connected.context;
        page = connected.page;
        ownership = "external_cdp";
        cdpUrl = connected.cdpUrl;
      } else {
        const launched = await launchPersistentConfiguredContext({
          profileDir: cfg.browserProfileDir,
          timeoutMs: options.launchTimeoutMs ?? 30_000,
        });
        browser = launched.browser;
        context = launched.context;
        page = launched.page;
        ownership = "managed_persistent";
        profileDir = launched.profileDir;
      }

      try {
        routeHandler = await installSsrfRouteGuard(context, blockPrivateNetworks, appPort);
      } catch (setupErr) {
        if (ownership === "managed_persistent") {
          await context.close().catch(() => {});
        } else if (browser) {
          await browser.close().catch(() => {});
        }
        throw setupErr;
      }

      const id = crypto.randomUUID();
      const contextId = crypto.randomUUID();
      const now = new Date().toISOString();
      const existingPages = context.pages().filter((p) => !p.isClosed());
      const trackedPages = existingPages.length > 0 ? existingPages : [page];

      const session: ManagedBrowserSession = {
        id,
        contextId,
        taskId: options.taskId,
        ownerId: options.ownerId,
        browser,
        context,
        pages: trackedPages,
        pageIds: new WeakMap<Page, string>(),
        pageById: new Map<string, Page>(),
        taskTabBindings: new Map<string, TaskTabBinding>(),
        tabLocks: new Map<string, string>(),
        activePageIndex: Math.max(0, trackedPages.indexOf(page)),
        status: options.taskId ? "active" : "idle",
        ownership,
        browserType: "managed",
        browserProfileId: options.browserProfileId ?? null,
        browserConnectionStatus: "connected",
        persistent: true,
        keepBrowserOpen: options.keepBrowserOpen ?? true,
        profileDir,
        cdpUrl,
        activeTaskId: options.taskId,
        lockAcquiredAt: options.taskId ? now : null,
        lastError: null,
        disconnectedByUser: false,
        routeHandler,
        browserVersion: browser ? browser.version() : "Microsoft Edge (persistent)",
        createdAt: now,
        lastActivityAt: now,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        idleTtlMs,
        blockPrivateNetworks,
        appPort,
        visitedUrls: new Set<string>(),
        suppressAutoTrackCount: 0,
        consoleErrors: [],
        networkErrors: [],
        lastHttpStatus: null,
        activeDialogs: [],
        trackedDownloads: [],
        observationSeq: 0,
        lastObservation: null,
        refDebugLogs: [],
        previewInFlight: null,
      };

      for (const p of trackedPages) {
        ensurePageId(session, p);
        attachPageListeners(session, p);
      }
      if (options.taskId) {
        const assignedPageId = ensurePageId(session, trackedPages[session.activePageIndex] || page);
        session.tabLocks.set(assignedPageId, options.taskId);
        session.taskTabBindings.set(options.taskId, {
          task_id: options.taskId,
          session_id: id,
          browser_context_id: contextId,
          page_id: assignedPageId,
          tab_index: session.activePageIndex,
          url: (trackedPages[session.activePageIndex] || page).url(),
          title: "",
          status: "active",
          updated_at: now,
        });
      }
      wireSessionLifecycleEvents(session);
      touchSession(session);
      sessions.set(id, session);
      persistentSessionByOwner.set(options.ownerId, id);
      return session;
    });
  }

  // ---- Standard Ephemeral Cloud Chromium / Non-Persistent Local Path (UNCHANGED) ----
  pruneDisconnectedSessions();
  const maxConcurrent = options.maxConcurrentSessions ?? 2;
  const activeOwnerCount = Array.from(sessions.values()).filter(
    (s) =>
      s.ownerId === options.ownerId &&
      (s.status === "active" || s.status === "paused" || s.status === "manual_takeover")
  ).length;
  if (activeOwnerCount >= maxConcurrent) {
    throw new Error(
      `Concurrent browser session limit reached (${activeOwnerCount}/${maxConcurrent}). Terminate an existing session or wait for a running task to finish.`
    );
  }

  const { browser } = await launchConfiguredBrowser(options.launchTimeoutMs ?? 30_000);
  const blockPrivateNetworks = options.blockPrivateNetworks ?? true;
  const appPort = options.appPort ?? Number(process.env.PORT || 3000);
  const idleTtlMs = Math.max(options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS);

  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let routeHandler: ((route: Route) => Promise<void>) | undefined;
  try {
    const userAgent = getBrowserUserAgent();
    context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: "en-IN",
      ...(userAgent ? { userAgent } : {}),
      ignoreHTTPSErrors: false,
    });
    routeHandler = await installSsrfRouteGuard(context, blockPrivateNetworks, appPort);

    page = await context.newPage();
  } catch (setupErr) {
    if (context) {
      await context.close().catch(() => {});
    }
    await browser.close().catch(() => {});
    throw setupErr;
  }

  const id = crypto.randomUUID();
  const contextId = crypto.randomUUID();
  const now = new Date().toISOString();

  const session: ManagedBrowserSession = {
    id,
    contextId,
    taskId: options.taskId,
    ownerId: options.ownerId,
    browser,
    context,
    pages: [page],
    pageIds: new WeakMap<Page, string>(),
    pageById: new Map<string, Page>(),
    taskTabBindings: new Map<string, TaskTabBinding>(),
    tabLocks: new Map<string, string>(),
    activePageIndex: 0,
    status: "active",
    ownership: cfg.executionMode === "cloud" ? "ephemeral_cloud" : "ephemeral_local",
    browserType: "managed",
    browserProfileId: null,
    browserConnectionStatus: "connected",
    persistent: false,
    keepBrowserOpen: false,
    profileDir: null,
    cdpUrl: null,
    activeTaskId: options.taskId,
    lockAcquiredAt: options.taskId ? now : null,
    lastError: null,
    disconnectedByUser: false,
    routeHandler,
    browserVersion: browser.version(),
    createdAt: now,
    lastActivityAt: now,
    expiresAt: new Date(Date.now() + idleTtlMs).toISOString(),
    idleTtlMs,
    blockPrivateNetworks,
    appPort,
    visitedUrls: new Set<string>(),
    suppressAutoTrackCount: 0,
    consoleErrors: [],
    networkErrors: [],
    lastHttpStatus: null,
    activeDialogs: [],
    trackedDownloads: [],
    observationSeq: 0,
    lastObservation: null,
    refDebugLogs: [],
    previewInFlight: null,
  };

  const pageId = ensurePageId(session, page);
  if (options.taskId) {
    session.tabLocks.set(pageId, options.taskId);
    session.taskTabBindings.set(options.taskId, {
      task_id: options.taskId,
      session_id: id,
      browser_context_id: contextId,
      page_id: pageId,
      tab_index: 0,
      url: page.url(),
      title: "",
      status: "active",
      updated_at: now,
    });
  }
  attachPageListeners(session, page);
  wireSessionLifecycleEvents(session);

  touchSession(session);
  sessions.set(id, session);
  return session;
}

export function getBrowserSession(sessionId: string): ManagedBrowserSession | null {
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (!isSessionAlive(session)) {
    removeSessionFromRegistries(session);
    return null;
  }
  if (!session.persistent && syncSessionPages(session).length === 0) {
    removeSessionFromRegistries(session);
    return null;
  }
  return session;
}

function readTitleWithTimeout(page: Page, timeoutMs = 1500): Promise<string> {
  return Promise.race([
    page.title().catch(() => ""),
    new Promise<string>((resolve) => setTimeout(() => resolve(""), timeoutMs)),
  ]);
}

export async function listBrowserSessionsForOwner(
  ownerId: string
): Promise<BrowserSessionInfo[]> {
  pruneDisconnectedSessions();
  const result: BrowserSessionInfo[] = [];
  for (const session of sessions.values()) {
    if (session.ownerId !== ownerId) continue;
    const livePages = syncSessionPages(session);
    const tabs: BrowserTabInfo[] = [];
    let currentUrl: string | null = null;
    let pageTitle: string | null = null;
    for (let i = 0; i < livePages.length; i++) {
      const p = livePages[i];
      if (p.isClosed()) continue;
      const title = await readTitleWithTimeout(p, 1500);
      const url = p.url();
      const active = i === session.activePageIndex;
      if (active) {
        currentUrl = url;
        pageTitle = title;
      }
      const pageId = ensurePageId(session, p);
      tabs.push({
        index: i,
        page_id: pageId,
        title,
        url,
        active,
        locked_by_task_id: session.tabLocks.get(pageId) ?? null,
      });
    }
    result.push({
      id: session.id,
      task_id: session.taskId,
      owner_id: session.ownerId,
      status: session.status,
      ownership: session.ownership,
      browser_type: session.browserType,
      browser_profile_id: session.browserProfileId,
      browser_connection_status: session.browserConnectionStatus,
      persistent: session.persistent,
      keep_browser_open: session.keepBrowserOpen,
      locked: Boolean(session.activeTaskId),
      locked_by_task_id: session.activeTaskId,
      profile_dir: session.profileDir,
      cdp_url: session.cdpUrl,
      last_error: session.lastError,
      browser_version: session.browserVersion,
      current_url: currentUrl,
      page_title: pageTitle,
      tabs,
      created_at: session.createdAt,
      last_activity_at: session.lastActivityAt,
      expires_at: session.expiresAt,
    });
  }
  return result;
}

export function listAllActiveBrowserSessionStats(): {
  active_sessions: number;
  persistent_sessions: number;
  cdp_attached_sessions: number;
} {
  pruneDisconnectedSessions();
  let active = 0;
  let persistent = 0;
  let cdp = 0;
  for (const s of sessions.values()) {
    if (s.status !== "closed" && s.status !== "expired") {
      active++;
      if (s.persistent) persistent++;
      if (s.ownership === "external_cdp") cdp++;
    }
  }
  return {
    active_sessions: active,
    persistent_sessions: persistent,
    cdp_attached_sessions: cdp,
  };
}

/**
 * Releases a task's execution lock when a task finishes, fails, cancels, or pauses.
 * In LOCAL persistent mode with keepBrowserOpen=true, Edge and all tabs/sessions remain open.
 * In CLOUD mode (or non-persistent local), behaves identically to closeBrowserSession.
 */
export async function releaseBrowserSession(
  sessionId: string,
  taskId?: string | null,
  options?: { forceClose?: boolean }
): Promise<{ released: boolean; keptOpen: boolean; status: BrowserSessionInfo["status"]; disconnectedOnly?: boolean }> {
  const session = sessions.get(sessionId);
  if (!session) {
    return { released: false, keptOpen: false, status: "closed" };
  }

  if (!session.persistent) {
    await closeBrowserSession(sessionId, "closed");
    return { released: true, keptOpen: false, status: "closed" };
  }

  return withOwnerLock(session.ownerId, async () => {
    const live = sessions.get(sessionId);
    if (!live) {
      return { released: false, keptOpen: false, status: "closed" };
    }
    if (live.activeTaskId && taskId && live.activeTaskId !== taskId) {
      // Do not disturb or unlock a persistent browser held by a different active task.
      return { released: false, keptOpen: true, status: live.status };
    }

    if (live.keepBrowserOpen && !options?.forceClose) {
      if (!isSessionAlive(live)) {
        removeSessionFromRegistries(live);
        return { released: true, keptOpen: false, status: "closed" };
      }
      if (taskId) {
        const binding = live.taskTabBindings.get(taskId);
        if (binding) {
          live.tabLocks.delete(binding.page_id);
          const boundPage = live.pageById.get(binding.page_id);
          live.taskTabBindings.set(taskId, {
            ...binding,
            url: boundPage && !boundPage.isClosed() ? boundPage.url() : binding.url,
            status: boundPage && !boundPage.isClosed() ? "idle" : "closed",
            updated_at: new Date().toISOString(),
          });
        }
      } else {
        live.tabLocks.clear();
      }
      if (!taskId || live.activeTaskId === taskId) {
        live.activeTaskId = null;
        live.lockAcquiredAt = null;
        live.taskId = null;
        live.status = live.tabLocks.size > 0 ? "active" : "idle";
      }
      live.lastPreviewAt = 0;
      touchSession(live);
      return { released: true, keptOpen: true, status: live.status };
    }

    const wasCdp = live.ownership === "external_cdp";
    await closeBrowserSession(sessionId, "closed");
    return { released: true, keptOpen: wasCdp, status: "closed", disconnectedOnly: wasCdp };
  });
}

export function setKeepBrowserOpen(sessionId: string, keepOpen: boolean): ManagedBrowserSession | null {
  const session = sessions.get(sessionId);
  if (!session) return null;
  session.keepBrowserOpen = Boolean(keepOpen);
  touchSession(session);
  return session;
}

/**
 * Explicitly closes a browser session (or ONLY disconnects if ownership is external_cdp so an
 * externally launched Edge instance is never terminated by Z-Operator).
 */
export async function closeBrowserSession(
  sessionId: string,
  reason: "closed" | "expired" = "closed"
): Promise<{ closed: boolean; disconnectedOnly: boolean }> {
  const session = sessions.get(sessionId);
  if (!session) return { closed: false, disconnectedOnly: false };

  session.disconnectedByUser = true;
  session.status = reason;
  session.activeTaskId = null;
  session.lockAcquiredAt = null;
  session.taskId = null;
  removeSessionFromRegistries(session);

  if (session.ownership === "external_cdp") {
    try {
      if (session.routeHandler) {
        await session.context.unroute("**/*", session.routeHandler).catch(() => {});
      }
    } catch {
      // Ignore unroute errors on closed transport
    }
    // Disconnect CDP client transport ONLY — never call context.close() on external Edge!
    if (session.browser && session.browser.isConnected()) {
      await session.browser.close().catch(() => {});
    }
    return { closed: true, disconnectedOnly: true };
  }

  try {
    await session.context.close();
  } catch {
    // Ignore teardown errors
  }
  if (session.browser) {
    try {
      await session.browser.close();
    } catch {
      // Ignore teardown errors
    }
  }
  return { closed: true, disconnectedOnly: false };
}

export async function reconnectPersistentBrowser(options: {
  ownerId: string;
  blockPrivateNetworks?: boolean;
  appPort?: number;
  useCdp?: boolean;
  cdpUrl?: string;
  userConsent?: boolean;
  force?: boolean;
}): Promise<ManagedBrowserSession> {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode !== "local") {
    throw new Error("Persistent browser reconnection is only available in LOCAL execution mode.");
  }
  if (options.useCdp) {
    if (!options.userConsent) {
      throw new Error("Explicit user consent is required before connecting to an external Edge browser over CDP.");
    }
    return connectExternalEdgeCdp({
      ownerId: options.ownerId,
      cdpUrl: options.cdpUrl || cfg.browserCdpUrl,
      userConsent: true,
      blockPrivateNetworks: options.blockPrivateNetworks,
      appPort: options.appPort,
      force: options.force,
    });
  }

  return withOwnerLock(options.ownerId, async () => {
    const existing = getPersistentSessionForOwner(options.ownerId);
    if (existing) {
      if (existing.activeTaskId && !options.force) {
        throw new BrowserLockError(
          `Cannot reconnect while task ${existing.activeTaskId.slice(0, 8)} holds the browser lock.`,
          existing.id,
          existing.activeTaskId
        );
      }
      // Verify responsiveness of existing persistent browser
      const pages = syncSessionPages(existing);
      if (pages.length > 0 && isSessionAlive(existing)) {
        const responsive = await pages[0]
          .evaluate(() => true)
          .then(() => true)
          .catch(() => false);
        if (responsive) {
          existing.lastError = null;
          touchSession(existing);
          return existing;
        }
      }
      // Stale/unresponsive -> tear down cleanly before relaunching with same dedicated profile
      await closeBrowserSession(existing.id, "closed");
    }

    // Launch fresh persistent Edge context using the SAME dedicated Z-Operator profile (cookies/logins persist)
    const blockPrivateNetworks = options.blockPrivateNetworks ?? true;
    const appPort = options.appPort ?? Number(process.env.PORT || 3000);
    const launched = await launchPersistentConfiguredContext({
      profileDir: cfg.browserProfileDir,
      timeoutMs: 30_000,
    });
    const routeHandler = await installSsrfRouteGuard(launched.context, blockPrivateNetworks, appPort);

    const id = crypto.randomUUID();
    const contextId = crypto.randomUUID();
    const now = new Date().toISOString();
    const existingPages = launched.context.pages().filter((p) => !p.isClosed());
    const trackedPages = existingPages.length > 0 ? existingPages : [launched.page];

    const session: ManagedBrowserSession = {
      id,
      contextId,
      taskId: null,
      ownerId: options.ownerId,
      browser: launched.browser,
      context: launched.context,
      pages: trackedPages,
      pageIds: new WeakMap<Page, string>(),
      pageById: new Map<string, Page>(),
      taskTabBindings: new Map<string, TaskTabBinding>(),
      tabLocks: new Map<string, string>(),
      activePageIndex: Math.max(0, trackedPages.indexOf(launched.page)),
      status: "idle",
      ownership: "managed_persistent",
      browserType: "managed",
      browserProfileId: null,
      browserConnectionStatus: "connected",
      persistent: true,
      keepBrowserOpen: true,
      profileDir: launched.profileDir,
      cdpUrl: null,
      activeTaskId: null,
      lockAcquiredAt: null,
      lastError: null,
      disconnectedByUser: false,
      routeHandler,
      browserVersion: launched.browser ? launched.browser.version() : "Microsoft Edge (persistent)",
      createdAt: now,
      lastActivityAt: now,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      idleTtlMs: DEFAULT_SESSION_TTL_MS,
      blockPrivateNetworks,
      appPort,
      visitedUrls: new Set<string>(),
      suppressAutoTrackCount: 0,
      consoleErrors: [],
      networkErrors: [],
      lastHttpStatus: null,
      activeDialogs: [],
      trackedDownloads: [],
      observationSeq: 0,
      lastObservation: null,
      refDebugLogs: [],
      previewInFlight: null,
    };

    for (const p of trackedPages) {
      attachPageListeners(session, p);
    }
    wireSessionLifecycleEvents(session);
    touchSession(session);
    sessions.set(id, session);
    persistentSessionByOwner.set(options.ownerId, id);
    return session;
  });
}

export async function connectExternalEdgeCdp(options: {
  ownerId: string;
  cdpUrl?: string;
  userConsent: boolean;
  blockPrivateNetworks?: boolean;
  appPort?: number;
  force?: boolean;
}): Promise<ManagedBrowserSession> {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode !== "local") {
    throw new Error("Connecting to an external Edge instance over CDP is only available in LOCAL execution mode.");
  }
  if (!options.userConsent) {
    throw new Error("Explicit user consent is required to connect to an external Edge browser.");
  }
  const cdpUrl = resolveBrowserCdpUrl(options.cdpUrl || cfg.browserCdpUrl);

  return withOwnerLock(options.ownerId, async () => {
    const existing = getPersistentSessionForOwner(options.ownerId);
    if (existing) {
      if (existing.activeTaskId && !options.force) {
        throw new BrowserLockError(
          `Cannot switch browser connection while task ${existing.activeTaskId.slice(0, 8)} holds the browser lock.`,
          existing.id,
          existing.activeTaskId
        );
      }
      await closeBrowserSession(existing.id, "closed");
    }

    const blockPrivateNetworks = options.blockPrivateNetworks ?? true;
    const appPort = options.appPort ?? Number(process.env.PORT || 3000);
    const connected = await connectExternalConfiguredBrowser({ cdpUrl, timeoutMs: 15_000 });
    const routeHandler = await installSsrfRouteGuard(connected.context, blockPrivateNetworks, appPort);

    const id = crypto.randomUUID();
    const contextId = crypto.randomUUID();
    const now = new Date().toISOString();
    const existingPages = connected.context.pages().filter((p) => !p.isClosed());
    const trackedPages = existingPages.length > 0 ? existingPages : [connected.page];

    const session: ManagedBrowserSession = {
      id,
      contextId,
      taskId: null,
      ownerId: options.ownerId,
      browser: connected.browser,
      context: connected.context,
      pages: trackedPages,
      pageIds: new WeakMap<Page, string>(),
      pageById: new Map<string, Page>(),
      taskTabBindings: new Map<string, TaskTabBinding>(),
      tabLocks: new Map<string, string>(),
      activePageIndex: Math.max(0, trackedPages.indexOf(connected.page)),
      status: "idle",
      ownership: "external_cdp",
      browserType: "my_edge",
      browserProfileId: null,
      browserConnectionStatus: "attached_cdp",
      persistent: true,
      keepBrowserOpen: true,
      profileDir: null,
      cdpUrl: connected.cdpUrl,
      activeTaskId: null,
      lockAcquiredAt: null,
      lastError: null,
      disconnectedByUser: false,
      routeHandler,
      browserVersion: connected.browser.version(),
      createdAt: now,
      lastActivityAt: now,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      idleTtlMs: DEFAULT_SESSION_TTL_MS,
      blockPrivateNetworks,
      appPort,
      visitedUrls: new Set<string>(),
      suppressAutoTrackCount: 0,
      consoleErrors: [],
      networkErrors: [],
      lastHttpStatus: null,
      activeDialogs: [],
      trackedDownloads: [],
      observationSeq: 0,
      lastObservation: null,
      refDebugLogs: [],
      previewInFlight: null,
    };

    for (const p of trackedPages) {
      attachPageListeners(session, p);
    }
    wireSessionLifecycleEvents(session);
    touchSession(session);
    sessions.set(id, session);
    persistentSessionByOwner.set(options.ownerId, id);
    return session;
  });
}

/**
 * Called ONLY on application shutdown (SIGINT / SIGTERM).
 * - External CDP browsers are safely disconnected (never killed).
 * - Managed persistent browsers are closed cleanly only when ZOP_CLOSE_BROWSER_ON_SHUTDOWN=true.
 * - Ephemeral sessions are always closed cleanly.
 */
export async function closeAllManagedBrowsersOnShutdown(): Promise<void> {
  const cfg = getRuntimeConfig();
  const activeSessions = Array.from(sessions.values());
  await Promise.all(
    activeSessions.map(async (session) => {
      if (session.ownership === "external_cdp") {
        await closeBrowserSession(session.id, "closed");
        return;
      }
      if (session.ownership === "managed_persistent" && !cfg.closeBrowserOnShutdown) {
        removeSessionFromRegistries(session);
        return;
      }
      await closeBrowserSession(session.id, "closed");
    })
  );
}

export function setSessionStatus(
  sessionId: string,
  status: BrowserSessionInfo["status"]
): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.status = status;
  touchSession(session);
}

export async function navigatePage(
  session: ManagedBrowserSession,
  rawUrl: string,
  timeoutMs = 20_000
): Promise<{ url: string; title: string; status: number | null }> {
  const check = await validateNavigationUrl(rawUrl, {
    blockPrivateNetworks: session.blockPrivateNetworks,
    appPort: session.appPort,
    allowLocalDemo: true,
  });
  if (!check.allowed || !check.normalizedUrl) {
    throw new Error(check.reason || `Blocked navigation URL: ${rawUrl}`);
  }
  touchSession(session);
  const page = getActivePage(session);
  session.lastHttpStatus = null;
  const resp = await page.goto(check.normalizedUrl, {
    waitUntil: "domcontentloaded",
    timeout: timeoutMs,
  });
  await page.waitForLoadState("networkidle", { timeout: 900 }).catch(() => {});
  let title = await page.title().catch(() => "");
  const status = resp ? resp.status() : session.lastHttpStatus;
  if (typeof status === "number") {
    session.lastHttpStatus = status;
  }
  if (status === 202 && !title) {
    await page.waitForTimeout(800).catch(() => {});
    title = await page.title().catch(() => "");
  }
  const finalUrl = page.url();
  if (finalUrl && /^https?:\/\//i.test(finalUrl)) {
    session.visitedUrls.add(unwrapAndNormalizeUrl(finalUrl));
  }
  return { url: finalUrl, title, status };
}

export async function openNewTab(
  session: ManagedBrowserSession,
  url?: string
): Promise<{ tabIndex: number; url: string; title: string }> {
  touchSession(session);
  const page = await session.context.newPage();
  if (!session.pages.includes(page)) {
    session.pages.push(page);
    attachPageListeners(session, page);
  }
  session.activePageIndex = session.pages.indexOf(page);
  if (url) {
    const nav = await navigatePage(session, url);
    return { tabIndex: session.activePageIndex, url: nav.url, title: nav.title };
  }
  return { tabIndex: session.activePageIndex, url: page.url(), title: "" };
}

export async function switchTab(
  session: ManagedBrowserSession,
  index: number
): Promise<{ tabIndex: number; pageId: string; url: string; title: string }> {
  touchSession(session);
  const validPages = syncSessionPages(session);
  if (index < 0 || index >= validPages.length) {
    throw new Error(`Tab index ${index} out of bounds (open tabs: ${validPages.length}).`);
  }
  session.activePageIndex = index;
  const page = validPages[index];
  const pageId = ensurePageId(session, page);
  await page.bringToFront().catch(() => {});
  return { tabIndex: index, pageId, url: page.url(), title: await page.title().catch(() => "") };
}

export async function switchTabByPageId(
  session: ManagedBrowserSession,
  pageId: string
): Promise<{ tabIndex: number; pageId: string; url: string; title: string }> {
  syncSessionPages(session);
  const page = session.pageById.get(pageId);
  if (!page || page.isClosed()) {
    throw new Error(`Tab ${pageId.slice(0, 8)} is closed or unavailable.`);
  }
  const idx = session.pages.indexOf(page);
  if (idx < 0) {
    throw new Error(`Tab ${pageId.slice(0, 8)} is not tracked in this session.`);
  }
  return switchTab(session, idx);
}

export async function observePage(
  session: ManagedBrowserSession,
  options?: { waitForSettle?: boolean; settleTimeoutMs?: number }
): Promise<PageObservation> {
  if (options?.waitForSettle) {
    await waitForPageSettle(session, options.settleTimeoutMs ?? 3_500);
  }
  touchSession(session);
  const page = getActivePage(session);
  try {
    return await extractPageObservation(session, page, true);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Execution context was destroyed|Cannot find context/i.test(msg)) {
      await waitForPageSettle(session, 3_500);
      return await extractPageObservation(session, getActivePage(session), true);
    }
    throw err;
  }
}

async function extractPageObservation(
  session: ManagedBrowserSession,
  page: Page,
  includeTabs = true
): Promise<PageObservation> {
  const tabs: BrowserTabInfo[] = [];
  if (includeTabs) {
    for (let i = 0; i < session.pages.length; i++) {
      const p = session.pages[i];
      if (p.isClosed()) continue;
      tabs.push({
        index: i,
        title: await p.title().catch(() => ""),
        url: p.url(),
        active: i === session.activePageIndex,
      });
    }
  }

  const nextObsSeq = (session.observationSeq || 0) + 1;
  session.observationSeq = nextObsSeq;
  const observationId = `obs_${nextObsSeq}_${crypto.randomBytes(3).toString("hex")}`;
  const isMainActivePage = includeTabs && session.pages[session.activePageIndex] === page;

  const domSnapshot = (await page.evaluate(`((OBS_ID) => {
    const MAX_ELEMENTS = 160;
    const vpWidth = Math.max(1, window.innerWidth || 1280);
    const vpHeight = Math.max(1, window.innerHeight || 720);

    // Lightweight idempotent mutation tracker so incremental DOM changes are observable
    try {
      if (!window.__zopMutationObserverInstalled && document.documentElement) {
        window.__zopMutationCount = 0;
        const obs = new MutationObserver(function (records) {
          window.__zopMutationCount = (window.__zopMutationCount || 0) + records.length;
        });
        obs.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["disabled", "aria-disabled", "aria-expanded", "aria-selected", "hidden", "open", "class"],
        });
        window.__zopMutationObserverInstalled = true;
      }
    } catch (e) {
      // Ignore MutationObserver errors on restricted docs
    }

    function clearPriorRefs(rootNode) {
      if (!rootNode || !rootNode.querySelectorAll) return;
      const tagged = rootNode.querySelectorAll("[data-zop-ref], [data-zop-obs]");
      for (const prev of tagged) {
        prev.removeAttribute("data-zop-ref");
        prev.removeAttribute("data-zop-obs");
      }
      const allEls = rootNode.querySelectorAll("*");
      for (const node of allEls) {
        if (node && node.shadowRoot) clearPriorRefs(node.shadowRoot);
      }
    }
    clearPriorRefs(document);

    function getParentOrShadowHost(el) {
      if (!el) return null;
      if (el.parentElement) return el.parentElement;
      const root = typeof el.getRootNode === "function" ? el.getRootNode() : null;
      if (root && typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) {
        return root.host || null;
      }
      return null;
    }

    function closestAcrossShadow(el, selector) {
      let cur = el;
      let steps = 0;
      while (cur && steps < 30) {
        if (cur instanceof HTMLElement && typeof cur.closest === "function") {
          const hit = cur.closest(selector);
          if (hit) return hit;
        }
        cur = getParentOrShadowHost(cur);
        steps++;
      }
      return null;
    }

    function getHiddenReason(el) {
      if (!el || !(el instanceof HTMLElement)) return "not_html_element";
      if (!el.isConnected) return "detached";
      if (el.tagName.toLowerCase() === "input" && (el.getAttribute("type") || "").toLowerCase() === "hidden") {
        return "input_type_hidden";
      }
      if (el.hasAttribute("hidden")) return "hidden_attribute";
      if (closestAcrossShadow(el, "[hidden], [aria-hidden='true'], [inert]")) {
        return "hidden_or_inert_ancestor";
      }
      const style = window.getComputedStyle(el);
      if (style.display === "none") return "display_none";
      if (style.visibility === "hidden" || style.visibility === "collapse") return "visibility_hidden";
      if (style.pointerEvents === "none") return "pointer_events_none";
      if (Number(style.opacity) === 0) return "opacity_zero";
      const clip = (style.clip || "").replace(/\\s+/g, "");
      if (clip === "rect(0px,0px,0px,0px)" || clip === "rect(0,0,0,0)") return "sr_only_clip";
      const clipPath = (style.clipPath || "").toLowerCase();
      if (clipPath.includes("inset(50%") || clipPath.includes("inset(100%")) return "sr_only_clip_path";
      if (typeof el.checkVisibility === "function") {
        try {
          if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
            return "check_visibility_false";
          }
        } catch (e) {
          // Ignore unsupported option fallback
        }
      }
      let cur = getParentOrShadowHost(el);
      let depth = 0;
      while (cur && depth < 14) {
        if (cur instanceof HTMLElement) {
          const pst = window.getComputedStyle(cur);
          if (pst.display === "none") return "ancestor_display_none";
          if (pst.visibility === "hidden" || pst.visibility === "collapse") return "ancestor_visibility_hidden";
          if (Number(pst.opacity) === 0) return "ancestor_opacity_zero";
        }
        cur = getParentOrShadowHost(cur);
        depth++;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return "zero_or_tiny_rect";
      return null;
    }

    function isVisible(el) {
      return getHiddenReason(el) === null;
    }

    function isIrrelevantFooterEl(el) {
      if (!el || !(el instanceof HTMLElement)) return false;
      const footerContainer = closestAcrossShadow(
        el,
        'footer, [role="contentinfo"], #footer, #footcnt, #fbar, [data-testid="footer"], [data-testid*="site-footer" i], [class*="site-footer" i], [id*="site-footer" i]'
      );
      if (!footerContainer) return false;
      // Preserve explicit form submit controls if a page puts a real newsletter/search form in footer
      if (footerContainer.closest && footerContainer.closest("main")) return false;
      return true;
    }

    function getLabel(el) {
      const aria = el.getAttribute("aria-label");
      if (aria) return aria.trim();
      const rootNode = typeof el.getRootNode === "function" ? el.getRootNode() : document;
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const parts = labelledBy
          .split(/\\s+/)
          .map(function (id) {
            const refEl =
              (rootNode && rootNode.getElementById ? rootNode.getElementById(id) : null) ||
              document.getElementById(id);
            return refEl ? (refEl.textContent || "").trim() : "";
          })
          .filter(Boolean);
        if (parts.length > 0) return parts.join(" ").replace(/\\s+/g, " ").trim();
      }
      const id = el.getAttribute("id");
      if (id) {
        const scope = rootNode && rootNode.querySelector ? rootNode : document;
        const lbl =
          scope.querySelector('label[for="' + CSS.escape(id) + '"]') ||
          document.querySelector('label[for="' + CSS.escape(id) + '"]');
        if (lbl && lbl.textContent) return lbl.textContent.trim();
      }
      const parentLabel = closestAcrossShadow(el, "label");
      if (parentLabel && parentLabel.textContent) return parentLabel.textContent.trim().slice(0, 80);
      const placeholder = el.getAttribute("placeholder") || el.getAttribute("data-placeholder");
      if (placeholder) return placeholder.trim();
      const title = el.getAttribute("title");
      if (title) return title.trim();
      if (el.tagName && el.tagName.toLowerCase() === "button") {
        const img = el.querySelector("img[alt], svg[aria-label]");
        if (img) {
          const alt = img.getAttribute("alt") || img.getAttribute("aria-label");
          if (alt) return alt.trim();
        }
      }
      return "";
    }

    function isEditableNode(el) {
      if (!el || !(el instanceof HTMLElement)) return false;
      const tag = el.tagName.toLowerCase();
      const role = (el.getAttribute("role") || "").toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (el.isContentEditable) return true;
      if (tag === "textarea") return !el.hasAttribute("readonly");
      if (tag === "input") {
        const nonText = ["hidden", "checkbox", "radio", "submit", "button", "reset", "image", "file", "range", "color"];
        return nonText.indexOf(type) === -1 && !el.hasAttribute("readonly");
      }
      return role === "textbox" || role === "searchbox";
    }

    const PRIORITY_ACTION_RE = /\\b(add to cart|add to bag|add to basket|add item|buy now|proceed to checkout|go to cart|view cart|place order|add to wishlist|checkout)\\b/i;
    const PRIORITY_ATTR_RE = /(add[-_ ]?to[-_ ]?(cart|bag|basket)|buy[-_ ]?now|checkout)/i;

    function isPriorityCommerceEl(el) {
      const text = ((el.textContent || "") + " " + (el.getAttribute("value") || "") + " " + (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "")).replace(/\\s+/g, " ").trim();
      const attrs = (el.getAttribute("id") || "") + " " + (el.getAttribute("name") || "") + " " + (el.getAttribute("data-testid") || "");
      return PRIORITY_ACTION_RE.test(text) || PRIORITY_ATTR_RE.test(attrs);
    }

    function getNearbyProductContext(el) {
      const container = closestAcrossShadow(
        el,
        'article, li, tr, [data-component-type="s-search-result"], [data-asin], [data-id], [class*="product-card"], [class*="productCard"], [class*="product-item"], [class*="product"], [class*="buybox"], [id*="buybox"], [id*="ppd"], [role="listitem"], [role="row"], [class*="card"], section, fieldset'
      );
      if (!container) return "";
      const heading = container.querySelector('h1, h2, h3, h4, legend, #productTitle, [class*="title"], [class*="Title"], [class*="name"], [class*="Name"]');
      const raw = heading && heading.textContent ? heading.textContent : container.textContent || "";
      const cleaned = raw.replace(/\\s+/g, " ").trim();
      return cleaned && cleaned.length > 2 ? cleaned.slice(0, 80) : "";
    }

    // Build structural & overlay region map so modals, drawers, left/right side panels, popovers, menus, and forms are explicitly tracked
    const regionMap = new Map();
    const detectedRegions = [];

    function classifyContainerRegion(node) {
      const tag = node.tagName.toLowerCase();
      const role = (node.getAttribute("role") || "").toLowerCase();
      const clsId = ((typeof node.className === "string" ? node.className : "") + " " + (node.id || "") + " " + (node.getAttribute("aria-label") || "")).toLowerCase();
      const st = window.getComputedStyle(node);
      const r = node.getBoundingClientRect();
      const isFloating = st.position === "fixed" || st.position === "sticky" || st.position === "absolute";

      if (tag === "dialog" && node.hasAttribute("open")) return { type: "dialog", isOverlay: true };
      if (node.getAttribute("aria-modal") === "true" || role === "alertdialog") return { type: "modal", isOverlay: true };
      if (role === "dialog") return { type: "dialog", isOverlay: isFloating };
      if (role === "menu" || role === "menubar" || role === "listbox") return { type: "menu", isOverlay: true };
      if (role === "alert" || role === "status") return { type: "notification", isOverlay: isFloating };
      if (typeof node.matches === "function") {
        try {
          if (node.matches("[popover]:popover-open")) return { type: "popover", isOverlay: true };
        } catch (e) {}
      }
      if (/(drawer|off[-_ ]?canvas|slide[-_ ]?panel|side[-_ ]?panel|cart[-_ ]?drawer|filter[-_ ]?drawer)/.test(clsId) && (isFloating || r.height > vpHeight * 0.4)) {
        if (r.left <= vpWidth * 0.2 && r.width <= vpWidth * 0.55) return { type: "left_panel", isOverlay: isFloating };
        if (r.right >= vpWidth * 0.78 && r.width <= vpWidth * 0.55) return { type: "right_panel", isOverlay: isFloating };
        return { type: "drawer", isOverlay: isFloating };
      }
      if (/(popover|dropdown[-_ ]?menu|tooltip)/.test(clsId) && isFloating) return { type: "popover", isOverlay: true };
      if (tag === "aside" || role === "complementary" || /(sidebar|side[-_ ]?bar|rail)/.test(clsId)) {
        if (r.left <= vpWidth * 0.2 && r.width <= vpWidth * 0.45) return { type: "left_panel", isOverlay: false };
        if (r.left >= vpWidth * 0.55 && r.width <= vpWidth * 0.45) return { type: "right_panel", isOverlay: false };
        return { type: "sidebar", isOverlay: false };
      }
      if (tag === "nav" || role === "navigation") return { type: "nav", isOverlay: false };
      if (tag === "header" || role === "banner") return { type: "header", isOverlay: false };
      if (tag === "form") return { type: "form", isOverlay: false };
      if (tag === "main" || role === "main") return { type: "main", isOverlay: false };
      return null;
    }

    const regionCandidateSelector =
      'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"], [popover], aside, [role="complementary"], nav, [role="navigation"], header, [role="banner"], main, [role="main"], form, [class*="drawer" i], [class*="panel" i], [class*="sidebar" i], [class*="popover" i], [id*="drawer" i], [id*="sidebar" i]';
    let regSeq = 1;
    for (const node of document.querySelectorAll(regionCandidateSelector)) {
      if (!(node instanceof HTMLElement)) continue;
      if (!isVisible(node)) continue;
      const r = node.getBoundingClientRect();
      if (r.width < 40 || r.height < 24) continue;
      const info = classifyContainerRegion(node);
      if (!info) continue;
      const id = "reg_" + (regSeq++);
      const heading = node.querySelector("h1, h2, h3, h4, [class*='title' i], [class*='heading' i]");
      const label = (
        node.getAttribute("aria-label") ||
        (heading && heading.textContent ? heading.textContent : "") ||
        node.getAttribute("id") ||
        ""
      )
        .replace(/\\s+/g, " ")
        .trim()
        .slice(0, 60);
      const regObj = {
        id,
        type: info.type,
        label: label || info.type,
        rect: {
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
        elementCount: 0,
        isOverlay: info.isOverlay,
      };
      regionMap.set(node, regObj);
      detectedRegions.push(regObj);
    }

    function findElementRegion(el) {
      let cur = el;
      let depth = 0;
      while (cur && depth < 30) {
        if (regionMap.has(cur)) return regionMap.get(cur);
        cur = getParentOrShadowHost(cur);
        depth++;
      }
      return null;
    }

    const interactiveSelector = [
      "a[href]",
      "button",
      "input",
      "textarea",
      "select",
      "summary",
      '[contenteditable]:not([contenteditable="false"])',
      '[role="button"]',
      '[role="link"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="tab"]',
      '[role="textbox"]',
      '[role="searchbox"]',
      '[role="combobox"]',
      '[role="listbox"]',
      '[role="option"]',
      '[role="menuitem"]',
      '[role="menuitemcheckbox"]',
      '[role="menuitemradio"]',
      '[role="switch"]',
      '[role="slider"]',
      '[role="treeitem"]',
      '[role="gridcell"]',
      "[onclick]",
      '[tabindex]:not([tabindex="-1"])',
    ].join(", ");

    const allInteractive = [];
    const shadowMeta = new WeakMap();
    let shadowRootsInspected = 0;

    function collectInteractiveTree(rootNode, inShadow, depth) {
      if (!rootNode || depth > 8) return;
      if (rootNode.querySelectorAll) {
        for (const el of rootNode.querySelectorAll(interactiveSelector)) {
          shadowMeta.set(el, inShadow);
          allInteractive.push(el);
        }
        // Discover custom clickable UI cards/tiles with pointer cursor that don't wrap native controls
        for (const cand of rootNode.querySelectorAll("div, span, li, section, article")) {
          if (!(cand instanceof HTMLElement)) continue;
          if (shadowMeta.has(cand)) continue;
          if (window.getComputedStyle(cand).cursor !== "pointer") continue;
          const r = cand.getBoundingClientRect();
          if (r.width < 18 || r.height < 18 || r.width > vpWidth * 0.9 || r.height > vpHeight * 0.85) continue;
          if (cand.querySelector("a[href], button, input, textarea, select, [role='button']")) continue;
          const txt = (cand.textContent || "").replace(/\\s+/g, " ").trim();
          if (!txt && !cand.getAttribute("aria-label") && !cand.querySelector("svg, img")) continue;
          shadowMeta.set(cand, inShadow);
          allInteractive.push(cand);
        }
        for (const child of rootNode.querySelectorAll("*")) {
          if (child && child.shadowRoot) {
            shadowRootsInspected++;
            collectInteractiveTree(child.shadowRoot, true, depth + 1);
          }
        }
      }
    }
    collectInteractiveTree(document, false, 0);

    const seenNodes = new Set();
    const visibleEls = [];
    let footerElementsFiltered = 0;

    for (const el of allInteractive) {
      if (seenNodes.has(el)) continue;
      seenNodes.add(el);
      if (!isVisible(el)) continue;
      if (isIrrelevantFooterEl(el)) {
        footerElementsFiltered++;
        continue;
      }
      visibleEls.push(el);
    }

    // Reserve priority slots: (1) editable inputs & active overlay/drawer/panel controls, (2) commerce action buttons, (3) rest
    const prioritySet = new Set();
    const commercePrioritySet = new Set();
    const priorityEls = [];

    for (const el of visibleEls) {
      const reg = findElementRegion(el);
      const isOverlayOrDrawer = Boolean(
        reg &&
          (reg.isOverlay ||
            reg.type === "modal" ||
            reg.type === "dialog" ||
            reg.type === "drawer" ||
            reg.type === "left_panel" ||
            reg.type === "right_panel" ||
            reg.type === "popover" ||
            reg.type === "menu")
      );
      if (isEditableNode(el) || isOverlayOrDrawer) {
        prioritySet.add(el);
        priorityEls.push(el);
        if (priorityEls.length >= 60) break;
      }
    }

    for (const el of visibleEls) {
      if (prioritySet.has(el)) continue;
      if (isPriorityCommerceEl(el)) {
        prioritySet.add(el);
        commercePrioritySet.add(el);
        priorityEls.push(el);
      }
      if (priorityEls.length >= 85) break;
    }

    const regularLimit = Math.max(0, MAX_ELEMENTS - priorityEls.length);
    const chosenSet = new Set(priorityEls);
    let regularCount = 0;
    for (const el of visibleEls) {
      if (chosenSet.has(el)) continue;
      if (regularCount >= regularLimit) break;
      chosenSet.add(el);
      regularCount++;
    }

    const chosenEls = visibleEls.filter(function (el) { return chosenSet.has(el); }).slice(0, MAX_ELEMENTS);
    const interactiveElements = [];
    const usedRefs = new Set();

    // Precompute label counts so identically labeled buttons/links get nearby disambiguation context
    const labelCounts = new Map();
    for (const el of chosenEls) {
      const key = (getLabel(el) || (el.textContent || "").replace(/\\s+/g, " ").trim()).slice(0, 60).toLowerCase();
      if (key) labelCounts.set(key, (labelCounts.get(key) || 0) + 1);
    }

    // Resolve deep activeElement across open shadow roots
    let deepActiveEl = document.activeElement;
    let activeDepth = 0;
    while (deepActiveEl && deepActiveEl.shadowRoot && deepActiveEl.shadowRoot.activeElement && activeDepth < 8) {
      deepActiveEl = deepActiveEl.shadowRoot.activeElement;
      activeDepth++;
    }
    let focusedElementRef = null;

    let refIdx = 1;
    for (const el of chosenEls) {
      let ref = "e" + (refIdx++);
      while (usedRefs.has(ref)) {
        ref = "e" + (refIdx++);
      }
      usedRefs.add(ref);
      el.setAttribute("data-zop-ref", ref);
      el.setAttribute("data-zop-obs", OBS_ID);
      if (el === deepActiveEl) {
        focusedElementRef = ref;
      }

      const tag = el.tagName.toLowerCase();
      const inputType = (el.getAttribute("type") || "").toLowerCase();
      const isPassword = tag === "input" && inputType === "password";
      const isCE = Boolean(el.isContentEditable);
      const editable = isEditableNode(el);
      const role =
        el.getAttribute("role") ||
        (isCE ? "textbox" : tag === "a" ? "link" : tag === "button" || tag === "summary" ? "button" : tag === "textarea" ? "textbox" : tag === "select" ? "combobox" : tag);
      const ariaLabel = (el.getAttribute("aria-label") || "").trim();
      const cleanText = (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 90);
      const cleanLabel = getLabel(el).slice(0, 80);
      const rect = el.getBoundingClientRect();
      const reg = findElementRegion(el);
      if (reg) reg.elementCount += 1;
      const inShadowDom = Boolean(shadowMeta.get(el));
      const ariaExpandedRaw = el.getAttribute("aria-expanded");
      const ariaSelectedRaw = el.getAttribute("aria-selected");
      const ariaCheckedRaw = el.getAttribute("aria-checked");
      const ariaHasPopupRaw = el.getAttribute("aria-haspopup");
      const hasIconOnly = !cleanText && Boolean(el.querySelector("svg, img, i, [class*='icon' i]"));

      const item = {
        ref,
        obsId: OBS_ID,
        tag,
        role,
        type: inputType,
        label: cleanLabel,
        text: cleanText,
        inFooter: false,
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        editable,
        contentEditable: isCE,
        clickable: !editable || tag === "button" || tag === "a" || role === "button" || role === "combobox",
        inShadowDom: inShadowDom || undefined,
        hasIconOnly: hasIconOnly || undefined,
        ariaExpanded: ariaExpandedRaw === "true" ? true : ariaExpandedRaw === "false" ? false : undefined,
        ariaSelected: ariaSelectedRaw === "true" ? true : ariaSelectedRaw === "false" ? false : undefined,
        ariaChecked: ariaCheckedRaw === "true" ? true : ariaCheckedRaw === "false" ? false : ariaCheckedRaw || undefined,
        ariaHasPopup: ariaHasPopupRaw || undefined,
        sourceLayer: inShadowDom || el.getAttribute("role") ? "semantic_dom" : "dom_structure",
      };
      if (reg) {
        item.regionId = reg.id;
        item.regionType = reg.type;
        item.regionLabel = reg.label;
      }
      if (ariaLabel) item.ariaLabel = ariaLabel.slice(0, 80);
      if (tag === "a") item.href = el.href || el.getAttribute("href") || undefined;
      if (el.getAttribute("name")) item.name = el.getAttribute("name") || undefined;
      if (el.getAttribute("placeholder") || el.getAttribute("data-placeholder")) {
        item.placeholder = (el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "").slice(0, 80);
      }
      if (el.getAttribute("id")) item.id = el.getAttribute("id") || undefined;
      if (el.getAttribute("data-testid")) item.dataTestId = el.getAttribute("data-testid") || undefined;
      if (tag === "input" || tag === "textarea" || tag === "select") {
        item.value = isPassword ? "[REDACTED]" : String(el.value || "").slice(0, 120);
        if (el.type === "checkbox" || el.type === "radio") {
          item.checked = Boolean(el.checked);
        }
      } else if (isCE) {
        const ceVal = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
        if (ceVal && ceVal !== item.placeholder) {
          item.value = ceVal.slice(0, 120);
        }
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") item.disabled = true;
      if (tag === "select") {
        item.options = Array.from(el.options)
          .slice(0, 20)
          .map(function (o) { return (o.text || "").trim() || o.value; });
      }
      const labelKey = (cleanLabel || cleanText).slice(0, 60).toLowerCase();
      const needsDisambiguation = Boolean(labelKey && (labelCounts.get(labelKey) || 0) > 1);
      if (commercePrioritySet.has(el) || needsDisambiguation || hasIconOnly) {
        const ctx = getNearbyProductContext(el);
        if (ctx) {
          if (commercePrioritySet.has(el)) item.context = ctx;
          item.nearbyContext = ctx;
        }
      }
      interactiveElements.push(item);
    }

    // Double-check uniqueness of assigned data-zop-ref values inside live DOM + shadow roots
    const refCounts = new Map();
    function countRefs(rootNode) {
      if (!rootNode || !rootNode.querySelectorAll) return;
      for (const tagged of rootNode.querySelectorAll("[data-zop-ref]")) {
        const r = tagged.getAttribute("data-zop-ref") || "";
        refCounts.set(r, (refCounts.get(r) || 0) + 1);
      }
      for (const n of rootNode.querySelectorAll("*")) {
        if (n && n.shadowRoot) countRefs(n.shadowRoot);
      }
    }
    countRefs(document);
    let duplicateRefsDetected = 0;
    for (const cnt of refCounts.values()) {
      if (cnt > 1) duplicateRefsDetected++;
    }

    const regions = detectedRegions
      .filter(function (reg) { return reg.isOverlay || reg.elementCount > 0; })
      .sort(function (a, b) { return Number(Boolean(b.isOverlay)) - Number(Boolean(a.isOverlay)); })
      .slice(0, 18);

    const tables = Array.from(document.querySelectorAll("table"))
      .slice(0, 5)
      .map(function (table) {
        const headerCells = Array.from(table.querySelectorAll("thead th"));
        const fallbackHeaderRow = headerCells.length === 0 ? table.querySelector("tr") : null;
        const headers = (
          headerCells.length > 0
            ? headerCells
            : fallbackHeaderRow
              ? Array.from(fallbackHeaderRow.querySelectorAll("th, td"))
              : []
        ).map(function (cell, i) {
          return (cell.textContent || "").replace(/\\s+/g, " ").trim() || ("col_" + (i + 1));
        });

        const bodyRows = Array.from(table.querySelectorAll("tbody tr"));
        const allRows =
          bodyRows.length > 0
            ? bodyRows
            : Array.from(table.querySelectorAll("tr")).slice(headerCells.length === 0 ? 1 : 0);

        const rows = allRows
          .slice(0, 150)
          .map(function (tr) {
            const cells = Array.from(tr.querySelectorAll("td, th")).map(function (c) {
              return (c.textContent || "").replace(/\\s+/g, " ").trim();
            });
            const obj = {};
            cells.forEach(function (val, idx) {
              const key = headers[idx] || ("col_" + (idx + 1));
              obj[key] = val;
            });
            return obj;
          })
          .filter(function (r) {
            return Object.values(r).some(function (v) { return v.length > 0; });
          });

        return { headers, rows, rowCount: rows.length };
      })
      .filter(function (t) { return t.rowCount > 0; });

    const PRICE_REGEX = /(?:₹|INR|Rs\\.?|\\$|US\\$|EUR|€|GBP|£|AED|SGD|CA\\$|AU\\$)\\s*[\\d,]+(?:\\.\\d{1,2})?/gi;

    function extractCardMetrics(text) {
      const prices = Array.from(text.matchAll(PRICE_REGEX)).map(function (m) { return m[0].trim(); });
      const discountMatch = text.match(/(\\d{1,2}%\\s*off|-\\d{1,2}%|save\\s+[^\\s,;]+)/i);
      const ratingMatch = text.match(/(\\d\\.\\d)\\s*(?:out of 5|\\/5|stars?)?/i);
      const reviewMatch = text.match(/([\\d,]+)\\s*(?:ratings?|reviews?)/i);
      const availMatch = text.match(/\\b(in stock|out of stock|currently unavailable|sold out|notify me|pre-order|available)\\b/i);
      return {
        price: prices[0] || "",
        original_price: prices.length > 1 ? prices[1] : "",
        discount: discountMatch ? discountMatch[1].trim() : "",
        rating: ratingMatch ? ratingMatch[1] : "",
        reviews: reviewMatch ? reviewMatch[1] : "",
        availability: availMatch ? availMatch[1].trim() : "",
      };
    }

    // Score candidate repeating containers generically (no hardcoded site rules)
    const candidateSelectors = [
      "[role='listitem'][data-asin]:not([data-asin=''])",
      ".s-result-item[data-asin]:not([data-asin=''])",
      "div.algo",
      "li.b_algo",
      "ol.searchCenterMiddle > li",
      "ol#b_results > li",
      "[data-testid*='product']",
      "[data-testid*='item']",
      "[data-testid*='card']",
      "[role='listitem']",
      "article",
      "[class*='product-card']",
      "[class*='productCard']",
      "[class*='algo']",
      "[class*='result']",
      "[class*='card']",
      "[class*='listing']",
      "[class*='product']",
      "ol > li",
      "ul > li",
    ];
    let bestItems = [];
    let bestScore = 0;

    for (const sel of candidateSelectors) {
      const nodes = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      if (nodes.length < 2 || nodes.length > 120) continue;
      const items = [];
      const acceptedNodes = [];
      let withLink = 0;
      let withPrice = 0;
      for (let idx = 0; idx < nodes.length && items.length < 40; idx++) {
        const node = nodes[idx];
        // Skip nested duplicate elements inside an already-accepted item container
        if (acceptedNodes.some(function (prev) { return prev.contains(node); })) continue;
        const text = (node.innerText || node.textContent || "").replace(/\\s+/g, " ").trim();
        if (text.length < 18 || text.length > 1600) continue;
        const heading = node.querySelector("h1, h2, h3, h4, [data-testid*='title'], [data-testid*='name'], [class*='title'], [class*='name'], strong");
        const links = Array.from(node.querySelectorAll("a[href]")).filter(function (a) {
          const href = a.getAttribute("href") || "";
          return href && !href.startsWith("javascript:") && !href.startsWith("#");
        });
        const headingLink = node.querySelector("h2 a[href], h3 a[href], h1 a[href]");
        const bestLink = headingLink || links.find(function (a) {
          const t = (a.textContent || "").trim();
          return t.length >= 6;
        }) || links[0];
        let title = (heading && heading.textContent ? heading.textContent : "").replace(/\\s+/g, " ").trim();
        if (!title && bestLink) {
          title = (bestLink.getAttribute("title") || bestLink.getAttribute("aria-label") || bestLink.textContent || "").replace(/\\s+/g, " ").trim();
        }
        const metrics = extractCardMetrics(text);
        if (bestLink && bestLink.href) withLink++;
        if (metrics.price) withPrice++;
        const entry = {
          index: String(items.length + 1),
          title: title.slice(0, 180),
          text: text.slice(0, 420),
        };
        if (bestLink && bestLink.href) entry.url = bestLink.href;
        if (metrics.price) entry.price = metrics.price;
        if (metrics.original_price) entry.original_price = metrics.original_price;
        if (metrics.discount) entry.discount = metrics.discount;
        if (metrics.rating) entry.rating = metrics.rating;
        if (metrics.reviews) entry.reviews = metrics.reviews;
        if (metrics.availability) entry.availability = metrics.availability;
        acceptedNodes.push(node);
        items.push(entry);
      }
      if (items.length < 2) continue;
      // Favor lists that have direct links and visible prices (real product/search listings)
      const score = items.length + withLink * 3 + withPrice * 5;
      if (score > bestScore) {
        bestScore = score;
        bestItems = items;
      }
    }
    const repeatedItems = bestItems;

    const paginationHints = interactiveElements
      .filter(function (el) {
        const combined = (el.text + " " + el.label + " " + (el.href || "")).toLowerCase();
        return (
          (el.tag === "a" || el.tag === "button") &&
          /\\b(next|next page|older|more|page\\s*\\d+|›|»|load more|show more)\\b/i.test(combined)
        );
      })
      .slice(0, 12)
      .map(function (el) { return { ref: el.ref, text: el.text || el.label, href: el.href }; });

    const forms = Array.from(document.querySelectorAll("form"))
      .slice(0, 6)
      .map(function (form, i) {
        return {
          id: form.id || ("form_" + (i + 1)),
          action: form.getAttribute("action") || "",
          method: (form.getAttribute("method") || "get").toLowerCase(),
          fields: Array.from(form.querySelectorAll("input, textarea, select"))
            .slice(0, 15)
            .map(function (f) {
              const isPwd = (f.type || "").toLowerCase() === "password";
              return {
                ref: f.getAttribute("data-zop-ref") || "",
                name: f.name || "",
                label: getLabel(f).slice(0, 60),
                type: (f.type || f.tagName.toLowerCase()).toLowerCase(),
                value: isPwd ? "[REDACTED]" : String(f.value || "").slice(0, 80),
              };
            }),
        };
      });

    const bodyText = (document.body ? document.body.innerText : "").replace(/\\s+/g, " ").trim();
    const titleAndTop = (document.title + " " + bodyText.slice(0, 600)).trim();

    function isLargeVisible(el) {
      if (!isVisible(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width >= 20 && rect.height >= 20;
    }

    const captchaNodes = Array.from(
      document.querySelectorAll(
        "iframe[src*='recaptcha'], iframe[src*='hcaptcha'], iframe[src*='challenges.cloudflare'], .cf-turnstile, #captcha, [data-sitekey], [data-captcha]"
      )
    ).filter(function (el) {
      if (!isLargeVisible(el)) return false;
      if (el.closest(".grecaptcha-badge")) return false;
      const src = (el.getAttribute("src") || "").toLowerCase();
      if (src.includes("size=invisible") || src.includes("badge=")) return false;
      return true;
    });

    const hasExplicitCaptchaText =
      /\\b(verify you are human|complete the captcha|i am not a robot|are you a robot|please solve the captcha|performing security verification|checking your browser before accessing)\\b/i.test(
        titleAndTop
      ) ||
      (/\\bsecurity check\\s+(required|needed|before continuing|to continue)\\b/i.test(titleAndTop) &&
        !/\\bsecurity check\\s+(passed|complete|completed|succeeded)\\b/i.test(titleAndTop));

    const visibleInputs = Array.from(document.querySelectorAll("input")).filter(isVisible);

    const hasVisibleOtpInput = visibleInputs.some(function (inp) {
      const autocomplete = (inp.getAttribute("autocomplete") || "").toLowerCase();
      if (autocomplete === "one-time-code") return true;
      const type = (inp.getAttribute("type") || "text").toLowerCase();
      if (["hidden", "checkbox", "radio", "submit", "button", "file", "search"].includes(type)) {
        return false;
      }
      const meta = [
        inp.getAttribute("name") || "",
        inp.getAttribute("id") || "",
        inp.getAttribute("placeholder") || "",
        inp.getAttribute("aria-label") || "",
        getLabel(inp) || "",
      ].join(" ");
      return /\\b(otp|totp|2fa|mfa|verification[\\s_-]?code|security[\\s_-]?code|one[\\s_-]?time|passcode|auth[\\s_-]?code)\\b/i.test(
        meta
      );
    });

    const hasActiveMfaPrompt =
      /\\b(enter (the|your) (6-digit |one-time |verification |security |2fa |mfa )?code|two-factor authentication (is )?required|multi-factor authentication (is )?required|check your authenticator app|approve the sign-in request|verify your identity to continue|please verify your login|one-time verification code sent)\\b/i.test(
        titleAndTop
      ) &&
      !/\\b(verification (complete|completed|succeeded|successful)|authenticated successfully)\\b/i.test(
        titleAndTop
      );

    const visiblePasswordInputs = visibleInputs.filter(function (inp) {
      return (inp.getAttribute("type") || "").toLowerCase() === "password";
    });
    const isPasswordChangeOnly =
      visiblePasswordInputs.length > 0 &&
      visiblePasswordInputs.some(function (inp) {
        const meta = [
          inp.getAttribute("name") || "",
          inp.getAttribute("id") || "",
          inp.getAttribute("placeholder") || "",
          getLabel(inp) || "",
        ].join(" ");
        return /\\b(current|old|new|confirm)\\s+password\\b/i.test(meta);
      });
    const hasLoginContext =
      visiblePasswordInputs.length > 0 &&
      !isPasswordChangeOnly &&
      visiblePasswordInputs.some(function (inp) {
        const form = inp.closest("form");
        const scopeText = (
          document.title +
          " " +
          (form ? form.innerText || "" : "") +
          " " +
          bodyText.slice(0, 500)
        ).slice(0, 1200);
        return /\\b(sign in|log in|login|sign-in|authenticate|welcome back|enter your password)\\b/i.test(
          scopeText
        );
      });

    let authChallengeDetected = null;
    if (captchaNodes.length > 0 || hasExplicitCaptchaText) {
      authChallengeDetected = "CAPTCHA or human verification challenge detected on this page.";
    } else if (hasVisibleOtpInput || hasActiveMfaPrompt) {
      authChallengeDetected = "MFA / one-time verification code prompt detected on this page.";
    } else if (hasLoginContext) {
      authChallengeDetected = "Sign-in form with password input detected.";
    }

    const canonicalLink = document.querySelector("link[rel='canonical']");
    const canonicalUrl = canonicalLink ? (canonicalLink.getAttribute("href") || "").trim() || null : null;

    const metaTags = {};
    const wantedMeta = [
      "description",
      "og:title",
      "og:url",
      "og:description",
      "og:type",
      "product:price:amount",
      "product:price:currency",
      "product:availability",
      "twitter:title",
    ];
    Array.from(document.querySelectorAll("meta[name], meta[property]")).forEach(function (m) {
      const k = (m.getAttribute("property") || m.getAttribute("name") || "").toLowerCase().trim();
      const v = (m.getAttribute("content") || "").trim();
      if (k && v && wantedMeta.indexOf(k) !== -1 && !metaTags[k]) {
        metaTags[k] = v.slice(0, 280);
      }
    });

    const structuredData = [];
    const jsonLdScripts = Array.from(document.querySelectorAll("script[type='application/ld+json']")).slice(0, 10);
    function summarizeJsonLd(obj) {
      if (!obj || typeof obj !== "object") return null;
      const t = obj["@type"];
      const types = Array.isArray(t) ? t.join(",") : String(t || "");
      const out = { type: types };
      if (obj.name) out.name = String(obj.name).slice(0, 180);
      if (obj.url) out.url = String(obj.url).slice(0, 300);
      if (obj.sku) out.sku = String(obj.sku).slice(0, 60);
      if (obj.brand) {
        out.brand = typeof obj.brand === "string" ? obj.brand.slice(0, 80) : String(obj.brand.name || "").slice(0, 80);
      }
      if (obj.description) out.description = String(obj.description).replace(/\\s+/g, " ").trim().slice(0, 280);
      if (obj.offers) {
        const offersArr = Array.isArray(obj.offers) ? obj.offers : [obj.offers];
        out.offers = offersArr.slice(0, 5).map(function (o) {
          return {
            price: o.price !== undefined ? String(o.price) : (o.lowPrice !== undefined ? String(o.lowPrice) : ""),
            highPrice: o.highPrice !== undefined ? String(o.highPrice) : "",
            priceCurrency: String(o.priceCurrency || ""),
            availability: String(o.availability || "").split("/").pop() || "",
            url: String(o.url || "").slice(0, 260),
          };
        });
      }
      if (obj.aggregateRating) {
        out.rating = String(obj.aggregateRating.ratingValue || "");
        out.reviewCount = String(obj.aggregateRating.reviewCount || obj.aggregateRating.ratingCount || "");
      }
      if (obj.itemListElement && Array.isArray(obj.itemListElement)) {
        out.items = obj.itemListElement.slice(0, 25).map(function (el) {
          const item = el && el.item ? el.item : el;
          return {
            name: String((item && item.name) || "").slice(0, 140),
            url: String((item && (item.url || item["@id"])) || "").slice(0, 260),
          };
        });
      }
      return out;
    }
    jsonLdScripts.forEach(function (s) {
      try {
        const parsed = JSON.parse(s.textContent || "");
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && Array.isArray(parsed["@graph"])
            ? parsed["@graph"]
            : [parsed];
        list.forEach(function (entry) {
          if (structuredData.length >= 8) return;
          const summary = summarizeJsonLd(entry);
          if (summary && /product|offer|itemlist|breadcrumblist|webpage/i.test(summary.type)) {
            structuredData.push(summary);
          }
        });
      } catch (e) {
        // Ignore invalid JSON-LD
      }
    });

    const priceHints = Array.from(new Set(
      Array.from(bodyText.matchAll(PRICE_REGEX))
        .map(function (m) { return m[0].replace(/\\s+/g, " ").trim(); })
        .filter(Boolean)
    )).slice(0, 25);

    const blockingOverlays = [];
    const overlayDiagnostics = [];
    const acceptedElements = [];
    const vpW = Math.max(1, window.innerWidth || 1280);
    const vpH = Math.max(1, window.innerHeight || 720);
    const vpArea = Math.max(1, vpW * vpH);

    function parseZIndex(st) {
      if (!st) return 0;
      const raw = st.zIndex;
      if (!raw || raw === "auto") return 0;
      const n = parseInt(raw, 10);
      return Number.isFinite(n) ? n : 0;
    }

    function getEffectiveZIndex(el) {
      let maxZ = 0;
      let cur = el;
      let depth = 0;
      while (cur && cur instanceof HTMLElement && depth < 6) {
        const z = parseZIndex(window.getComputedStyle(cur));
        if (z > maxZ) maxZ = z;
        cur = cur.parentElement;
        depth++;
      }
      return maxZ;
    }

    function parseBgAlpha(color) {
      if (!color) return 0;
      const c = String(color).trim().toLowerCase();
      if (c === "transparent") return 0;
      const rgba = c.match(/rgba\\([^,]+,[^,]+,[^,]+,\\s*([0-9.]+)\\)/);
      if (rgba) return parseFloat(rgba[1]) || 0;
      if (/^rgb\\(/.test(c)) return 1;
      return 0;
    }

    function getViewportIntersection(rect) {
      const left = Math.max(0, rect.left);
      const top = Math.max(0, rect.top);
      const right = Math.min(vpW, rect.right);
      const bottom = Math.min(vpH, rect.bottom);
      const width = Math.max(0, right - left);
      const height = Math.max(0, bottom - top);
      return { left, top, right, bottom, width, height, area: width * height };
    }

    function getEffectiveOpacity(el) {
      let op = 1;
      let cur = el;
      let depth = 0;
      while (cur && cur instanceof HTMLElement && depth < 10) {
        const st = window.getComputedStyle(cur);
        const v = Number(st.opacity);
        if (Number.isFinite(v)) op *= v;
        if (op <= 0.05) return op;
        cur = cur.parentElement;
        depth++;
      }
      return op;
    }

    function findBackdropElement(ov) {
      // Check fixed full-viewport scrim/backdrop siblings or parent wrappers
      const candidates = [];
      if (ov.parentElement) {
        for (const sib of Array.from(ov.parentElement.children)) {
          if (sib !== ov && sib instanceof HTMLElement) candidates.push(sib);
        }
        if (ov.parentElement instanceof HTMLElement && ov.parentElement !== document.body && ov.parentElement !== document.documentElement) {
          candidates.push(ov.parentElement);
        }
      }
      for (const node of candidates) {
        if (!isVisible(node)) continue;
        const st = window.getComputedStyle(node);
        if (st.pointerEvents === "none") continue;
        if (st.position !== "fixed" && st.position !== "absolute") continue;
        const inter = getViewportIntersection(node.getBoundingClientRect());
        if (inter.area / vpArea < 0.6) continue;
        const bgAlpha = parseBgAlpha(st.backgroundColor);
        const hasBlur = (st.backdropFilter || "").includes("blur") || (st.webkitBackdropFilter || "").includes("blur");
        const isBackdropHint = /(backdrop|scrim|mask|dimmer|curtain|modal-bg|overlay-bg|lightbox-bg)/i.test(
          (node.className && typeof node.className === "string" ? node.className : "") + " " + (node.id || "")
        );
        const hasOverlayLook = bgAlpha >= 0.15 || hasBlur || isBackdropHint || node.contains(ov);
        if (hasOverlayLook && getEffectiveZIndex(node) >= 1) {
          return node;
        }
      }
      return null;
    }

    function isInsideNonModalChrome(el, isStrictModalAttr) {
      if (isStrictModalAttr) return false;
      const chromeSelector =
        'header, nav, footer, aside, [role="banner"], [role="navigation"], [role="contentinfo"], [role="complementary"], [role="search"], [role="listbox"], [role="menu"], [role="menubar"], [role="combobox"], [role="grid"], [role="tree"], [role="feed"]';
      const selfTag = el.tagName.toLowerCase();
      const selfRole = (el.getAttribute("role") || "").toLowerCase();
      if (
        selfTag === "main" ||
        selfTag === "header" ||
        selfTag === "nav" ||
        selfTag === "aside" ||
        selfTag === "footer" ||
        ["main", "banner", "navigation", "contentinfo", "complementary", "search", "listbox", "menu", "menubar", "combobox", "grid", "tree", "feed"].indexOf(selfRole) !== -1
      ) {
        return true;
      }
      if (el.closest('[role="search"], [role="listbox"], [role="menu"], [role="combobox"], [aria-autocomplete]')) {
        return true;
      }
      // Elements inside main/header/nav/aside/footer that don't declare aria-modal/dialog[open]/alertdialog
      // and are NOT fixed high-z-index floating layers are normal site UI (cards, ribbons, filters, menus).
      const st = window.getComputedStyle(el);
      if (el.closest(chromeSelector) && st.position !== "fixed") {
        return true;
      }
      return false;
    }

    function containsPrimaryPageContent(el) {
      if (el.querySelector('main, [role="main"], #search, [data-component-type="s-search-results"]')) {
        return true;
      }
      const searchForm = el.querySelector('form[role="search"], input[type="search"]');
      if (searchForm && isVisible(searchForm)) {
        return true;
      }
      const productCards = el.querySelectorAll(
        '[data-component-type="s-search-result"], [data-asin]:not([data-asin=""]), article, [role="listitem"]'
      );
      if (productCards.length >= 3) {
        return true;
      }
      const visibleLinks = el.querySelectorAll("a[href]");
      if (visibleLinks.length >= 16) {
        return true;
      }
      return false;
    }

    function hasHitTestBlocker(el, backdropEl, checkNode) {
      if (!checkNode || !(checkNode instanceof Element)) return false;
      if (el === checkNode || el.contains(checkNode)) return true;
      if (backdropEl && (backdropEl === checkNode || backdropEl.contains(checkNode))) return true;
      return false;
    }

    function getControlSamplePoints(excludeEl, excludeBackdrop) {
      const pts = [];
      const selector = 'input:not([type="hidden"]), button, a[href], select, textarea, [role="button"], [role="searchbox"]';
      const nodes = Array.from(document.querySelectorAll(selector));
      for (const n of nodes) {
        if (pts.length >= 8) break;
        if (!(n instanceof HTMLElement)) continue;
        if (excludeEl.contains(n)) continue;
        if (excludeBackdrop && excludeBackdrop.contains(n)) continue;
        if (!isVisible(n)) continue;
        const r = n.getBoundingClientRect();
        const inter = getViewportIntersection(r);
        if (inter.width < 8 || inter.height < 8) continue;
        pts.push({
          x: Math.round(inter.left + inter.width / 2),
          y: Math.round(inter.top + inter.height / 2),
        });
      }
      return pts;
    }

    const overlayCandidates = Array.from(
      document.querySelectorAll(
        '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog, [class*="modal"], [class*="Modal"], [class*="overlay"], [class*="Overlay"], [class*="cookie"], [class*="Cookie"], [id*="cookie"], [id*="paywall"], [class*="paywall"], [data-testid*="modal" i], [data-testid*="dialog" i]'
      )
    );

    const sampleGrid = [
      { x: Math.round(vpW * 0.5), y: Math.round(vpH * 0.5), isCenter: true },
      { x: Math.round(vpW * 0.35), y: Math.round(vpH * 0.35), isCenter: false },
      { x: Math.round(vpW * 0.65), y: Math.round(vpH * 0.35), isCenter: false },
      { x: Math.round(vpW * 0.35), y: Math.round(vpH * 0.65), isCenter: false },
      { x: Math.round(vpW * 0.65), y: Math.round(vpH * 0.65), isCenter: false },
      { x: Math.round(vpW * 0.5), y: Math.round(vpH * 0.25), isCenter: false },
      { x: Math.round(vpW * 0.5), y: Math.round(vpH * 0.75), isCenter: false },
      { x: Math.round(vpW * 0.2), y: Math.round(vpH * 0.5), isCenter: false },
      { x: Math.round(vpW * 0.8), y: Math.round(vpH * 0.5), isCenter: false },
    ];

    const MAX_DIAGNOSTICS = 12;

    for (let cIdx = 0; cIdx < overlayCandidates.length; cIdx++) {
      const ov = overlayCandidates[cIdx];
      if (!ov || !(ov instanceof HTMLElement)) continue;
      const tag = ov.tagName.toLowerCase();
      const role = (ov.getAttribute("role") || "").toLowerCase() || null;
      const ariaModal = ov.getAttribute("aria-modal");
      const ariaHidden = ov.getAttribute("aria-hidden");
      const rect = ov.getBoundingClientRect();
      const style = window.getComputedStyle(ov);
      const inter = getViewportIntersection(rect);
      const areaRatio = Number(((rect.width * rect.height) / vpArea).toFixed(3));
      const viewportCoverageRatio = Number((inter.area / vpArea).toFixed(3));
      const zIndex = getEffectiveZIndex(ov);
      const effOpacity = getEffectiveOpacity(ov);
      const visible = isVisible(ov) && effOpacity > 0.05;
      const connected = Boolean(ov.isConnected);
      const bRect = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };

      const pushDiag = function (accepted, reason, extra) {
        if (overlayDiagnostics.length >= MAX_DIAGNOSTICS && !accepted) return;
        overlayDiagnostics.push({
          candidateIndex: cIdx,
          accepted,
          kind: extra && extra.kind ? extra.kind : undefined,
          tag,
          role,
          ariaModal,
          ariaHidden,
          visible,
          connected,
          boundingRect: bRect,
          position: style.position || "static",
          zIndex,
          pointerEvents: style.pointerEvents || "auto",
          areaRatio,
          viewportCoverageRatio,
          hasBackdrop: Boolean(extra && extra.hasBackdrop),
          blocksCenter: Boolean(extra && extra.blocksCenter),
          blocksInteractiveCount: (extra && extra.blocksInteractiveCount) || 0,
          blocksTarget: Boolean(extra && extra.blocksTarget),
          hitPointsCount: (extra && extra.hitPointsCount) || 0,
          confidence: (extra && extra.confidence) || 0,
          evidence: (extra && extra.evidence) || [],
          reason,
          observationId: OBS_ID,
          url: window.location.href,
          title: document.title,
        });
      };

      if (!connected) {
        pushDiag(false, "detached_element");
        continue;
      }
      if (tag === "dialog" && !ov.hasAttribute("open")) {
        continue;
      }
      if (!visible) {
        if (role === "dialog" || role === "alertdialog" || ariaModal === "true" || tag === "dialog") {
          pushDiag(false, "hidden_or_zero_opacity");
        }
        continue;
      }
      if (style.pointerEvents === "none") {
        pushDiag(false, "pointer_events_none");
        continue;
      }
      if (inter.width < 160 || inter.height < 64) {
        continue;
      }

      const isNativeOpenDialog = tag === "dialog" && ov.hasAttribute("open");
      const isAriaModalTrue = ariaModal === "true";
      const isAlertDialog = role === "alertdialog";
      const isDialogRole = role === "dialog";
      const isStrictModalAttr = isNativeOpenDialog || isAriaModalTrue || isAlertDialog;

      if (isInsideNonModalChrome(ov, isStrictModalAttr)) {
        pushDiag(false, "non_modal_semantic_container");
        continue;
      }

      if (!isStrictModalAttr && containsPrimaryPageContent(ov)) {
        pushDiag(false, "contains_primary_page_content");
        continue;
      }

      const isFloatingPos = style.position === "fixed" || style.position === "absolute";
      const isStickyPos = style.position === "sticky";
      if (!isStrictModalAttr && (isStickyPos || !isFloatingPos)) {
        pushDiag(false, "non_modal_flow_or_sticky_element");
        continue;
      }

      const ovText = (ov.innerText || ov.textContent || "").replace(/\\s+/g, " ").trim();
      if (!ovText || ovText.length < 12) {
        pushDiag(false, "insufficient_text");
        continue;
      }

      // Skip links, autocomplete dropdowns, and shipping/promo messages without real modal backing
      const isSkipLinkOrNavText =
        /^skip to\\b/i.test(ovText) && ovText.length < 120 && !isStrictModalAttr;
      if (isSkipLinkOrNavText) {
        pushDiag(false, "skip_link_or_navigation_widget");
        continue;
      }

      const backdropEl = findBackdropElement(ov);
      const ovBgAlpha = parseBgAlpha(style.backgroundColor);
      const ovHasBlur =
        (style.backdropFilter || "").includes("blur") ||
        (style.webkitBackdropFilter || "").includes("blur");
      const selfIsBackdropOverlay =
        isFloatingPos &&
        viewportCoverageRatio >= 0.6 &&
        (ovBgAlpha >= 0.15 || ovHasBlur || zIndex >= 10);
      const hasBackdrop = Boolean(backdropEl || selfIsBackdropOverlay);

      let blocksCenter = false;
      let hitPointsCount = 0;
      for (const pt of sampleGrid) {
        const hit = document.elementFromPoint(pt.x, pt.y);
        if (hasHitTestBlocker(ov, backdropEl, hit)) {
          hitPointsCount++;
          if (pt.isCenter) blocksCenter = true;
        }
      }

      const controlPts = getControlSamplePoints(ov, backdropEl);
      let blocksInteractiveCount = 0;
      for (const cp of controlPts) {
        const hit = document.elementFromPoint(cp.x, cp.y);
        if (hasHitTestBlocker(ov, backdropEl, hit)) {
          blocksInteractiveCount++;
        }
      }
      const blocksTarget = blocksCenter || blocksInteractiveCount > 0;

      // Determine semantic overlay kind using strict text patterns + structure
      const isPaywallText =
        /\\b(subscribe to continue|subscription required|paywall|unlock this article|members only|start your free trial to read|sign in to continue reading)\\b/i.test(
          ovText
        );
      const hasConsentButtons = Array.from(ov.querySelectorAll('button, a, [role="button"]')).some(function (b) {
        const lbl = ((b.textContent || "") + " " + (b.getAttribute("aria-label") || "")).trim();
        return /\\b(accept|agree|allow all|reject|decline|manage cookies|cookie settings|privacy preferences|got it)\\b/i.test(lbl);
      });
      const isCookieText =
        /\\b(cookie|cookies|privacy preferences|consent|accept all|manage cookies)\\b/i.test(ovText);
      const isCookieBanner = isCookieText && hasConsentButtons;

      // Avoid double-reporting nested elements inside an already accepted modal wrapper
      let isDuplicateNested = false;
      for (const prev of acceptedElements) {
        if (prev.contains(ov) || ov.contains(prev)) {
          isDuplicateNested = true;
          break;
        }
      }
      if (isDuplicateNested) {
        continue;
      }

      const evidence = [];
      if (isNativeOpenDialog) evidence.push("native_dialog_open");
      if (isAriaModalTrue) evidence.push("aria_modal_true");
      if (isAlertDialog) evidence.push("role_alertdialog");
      if (isDialogRole) evidence.push("role_dialog");
      if (isFloatingPos) evidence.push("position_" + style.position);
      if (zIndex >= 10) evidence.push("elevated_z_index:" + zIndex);
      if (hasBackdrop) evidence.push("backdrop_or_scrim");
      if (blocksCenter) evidence.push("blocks_viewport_center");
      if (blocksInteractiveCount > 0) evidence.push("blocks_interactive_controls:" + blocksInteractiveCount);
      if (hitPointsCount >= 3) evidence.push("hit_test_coverage:" + hitPointsCount + "/9");
      if (isPaywallText) evidence.push("paywall_text");
      if (isCookieBanner) evidence.push("cookie_consent_with_actions");

      // Multi-signal acceptance rules: require genuine blocking proof, never class name or role="dialog" alone!
      const isNativeBlockingDialog =
        isNativeOpenDialog &&
        (hasBackdrop || blocksCenter || blocksInteractiveCount > 0 || (isFloatingPos && viewportCoverageRatio >= 0.05));
      const isAriaModalBlocking =
        isAriaModalTrue &&
        (isDialogRole || isAlertDialog || isNativeOpenDialog) &&
        (hasBackdrop || blocksCenter || blocksInteractiveCount > 0 || (isFloatingPos && zIndex >= 1));
      const isAlertDialogBlocking =
        isAlertDialog &&
        (isFloatingPos || hasBackdrop) &&
        (blocksCenter || blocksInteractiveCount > 0 || (zIndex >= 10 && viewportCoverageRatio >= 0.06));
      const isBackdropOverlayBlocking =
        isFloatingPos &&
        zIndex >= 10 &&
        ((hasBackdrop && (blocksCenter || blocksInteractiveCount > 0)) ||
          (hitPointsCount >= 4 && blocksCenter && blocksInteractiveCount >= 1));
      const isPaywallBlocking =
        isPaywallText &&
        style.position === "fixed" &&
        zIndex >= 10 &&
        (blocksCenter || blocksInteractiveCount > 0 || viewportCoverageRatio >= 0.14);
      const isCookieBlocking =
        isCookieBanner &&
        style.position === "fixed" &&
        zIndex >= 10 &&
        (blocksCenter || blocksInteractiveCount > 0 || viewportCoverageRatio >= 0.14) &&
        !ov.closest("header, nav, main, aside, footer");

      // Ordinary fixed/floating promo banner or plain role="dialog" with no blocking evidence -> REJECT
      const accepted =
        isNativeBlockingDialog ||
        isAriaModalBlocking ||
        isAlertDialogBlocking ||
        isBackdropOverlayBlocking ||
        isPaywallBlocking ||
        isCookieBlocking;

      let kind = "modal";
      if (isPaywallBlocking || (accepted && isPaywallText)) kind = "paywall";
      else if (isCookieBlocking || (accepted && isCookieBanner)) kind = "cookie";
      else if (isNativeOpenDialog || isDialogRole || isAlertDialog) kind = "dialog";
      else if (!isStrictModalAttr) kind = "overlay";

      let confidence = 0;
      if (isNativeBlockingDialog || isAriaModalBlocking) confidence = 0.95;
      else if (isAlertDialogBlocking) confidence = 0.9;
      else if (isBackdropOverlayBlocking) confidence = blocksCenter && blocksInteractiveCount > 0 ? 0.88 : 0.78;
      else if (isPaywallBlocking || isCookieBlocking) confidence = 0.82;
      else confidence = 0.2;

      if (!accepted) {
        let rejReason = "non_blocking_banner_or_panel";
        if (isDialogRole && !isAriaModalTrue) rejReason = "role_dialog_without_blocking_evidence";
        else if (isFloatingPos && !hasBackdrop && !blocksTarget) rejReason = "floating_without_backdrop_or_obstruction";
        else if (isCookieText && !hasConsentButtons) rejReason = "non_blocking_cookie_text_without_actions";
        pushDiag(false, rejReason, {
          kind,
          hasBackdrop,
          blocksCenter,
          blocksInteractiveCount,
          blocksTarget,
          hitPointsCount,
          confidence,
          evidence,
        });
        continue;
      }

      const accReason = isNativeBlockingDialog
        ? "native_open_dialog_blocking"
        : isAriaModalBlocking
          ? "aria_modal_dialog_blocking"
          : isAlertDialogBlocking
            ? "alertdialog_blocking"
            : isPaywallBlocking
              ? "fixed_paywall_blocking"
              : isCookieBlocking
                ? "fixed_cookie_consent_blocking"
                : "verified_backdrop_hit_test_overlay";

      acceptedElements.push(ov);
      pushDiag(true, accReason, {
        kind,
        hasBackdrop,
        blocksCenter,
        blocksInteractiveCount,
        blocksTarget,
        hitPointsCount,
        confidence,
        evidence,
      });

      blockingOverlays.push({
        kind,
        text: ovText.slice(0, 240),
        ref: ov.getAttribute("data-zop-ref") || undefined,
        tag,
        role,
        ariaModal,
        visible,
        connected,
        boundingRect: bRect,
        position: style.position || "static",
        zIndex,
        pointerEvents: style.pointerEvents || "auto",
        areaRatio,
        viewportCoverageRatio,
        hasBackdrop,
        blocksCenter,
        blocksInteractiveCount,
        blocksTarget,
        confidence,
        evidence,
        reason: accReason,
        observationId: OBS_ID,
        url: window.location.href,
        title: document.title,
      });
      if (blockingOverlays.length >= 4) break;
    }

    const hasCardInput = visibleInputs.some(function (inp) {
      const ac = (inp.getAttribute("autocomplete") || "").toLowerCase();
      if (/^cc-/.test(ac)) return true;
      const meta = [
        inp.getAttribute("name") || "",
        inp.getAttribute("id") || "",
        inp.getAttribute("placeholder") || "",
        getLabel(inp) || "",
      ].join(" ");
      return /\\b(card number|credit card|debit card|cvv|cvc|expiry|expiration date|billing address)\\b/i.test(meta);
    });
    const hasPaymentButton = interactiveElements.some(function (el) {
      const label = ((el.text || "") + " " + (el.label || "")).trim();
      return /\\b(pay now|place order|place your order|complete purchase|confirm payment|submit payment|confirm order)\\b/i.test(label);
    });
    const paymentOrConfirmationDetected =
      hasCardInput || hasPaymentButton
        ? "Payment details or final purchase/order confirmation control detected."
        : null;

    const permissionPromptDetected =
      /\\b(wants to access your (location|camera|microphone)|allow notifications|grant permission|authorize access to your account)\\b/i.test(
        titleAndTop
      )
        ? "Website requested explicit browser or account permission."
        : null;

    const statusSignals = [];
    const statusNodes = Array.from(
      document.querySelectorAll('[role="alert"], [role="status"], [aria-live], .alert, .toast, .notification, .success, .error, .status-banner, main h1, main h2')
    );
    for (const sn of statusNodes) {
      if (!isVisible(sn)) continue;
      const txt = (sn.innerText || sn.textContent || "").replace(/\\s+/g, " ").trim();
      if (txt && txt.length >= 4 && txt.length <= 240 && statusSignals.indexOf(txt) === -1) {
        statusSignals.push(txt);
      }
      if (statusSignals.length >= 10) break;
    }

    return {
      title: document.title,
      url: window.location.href,
      observationId: OBS_ID,
      footerElementsFiltered,
      duplicateRefsDetected,
      visibleText: bodyText.slice(0, 12000),
      interactiveElements,
      regions,
      shadowRootsInspected,
      mutationCount: Number(window.__zopMutationCount || 0),
      focusedElementRef,
      tables,
      repeatedItems,
      paginationHints,
      forms,
      authChallengeDetected,
      blockingOverlays,
      overlayDiagnostics,
      paymentOrConfirmationDetected,
      permissionPromptDetected,
      statusSignals,
      canonicalUrl,
      metaTags,
      structuredData,
      priceHints,
    };
  })(${JSON.stringify(observationId)})`)) as Omit<
    PageObservation,
    "tabs" | "consoleErrors" | "networkErrors" | "accessBlockedReason" | "pageType" | "lastHttpStatus" | "activeDialogs"
  > & { duplicateRefsDetected?: number };

  if (domSnapshot.duplicateRefsDetected && domSnapshot.duplicateRefsDetected > 0) {
    console.warn(
      "[ZOP-DOM-REF]",
      JSON.stringify({
        phase: "observe",
        observationId,
        url: domSnapshot.url,
        duplicateRefsDetected: domSnapshot.duplicateRefsDetected,
      })
    );
  }

  if (
    (domSnapshot.blockingOverlays && domSnapshot.blockingOverlays.length > 0) ||
    (domSnapshot.overlayDiagnostics && domSnapshot.overlayDiagnostics.length > 0)
  ) {
    const acceptedCount = domSnapshot.blockingOverlays?.length || 0;
    const rejected = (domSnapshot.overlayDiagnostics || []).filter((d) => !d.accepted);
    if (acceptedCount > 0) {
      for (const ov of domSnapshot.blockingOverlays) {
        console.info(
          "[ZOP-OBSTACLE]",
          JSON.stringify({
            decision: "accepted_blocking_overlay",
            category: "popup_overlay",
            kind: ov.kind,
            tag: ov.tag,
            role: ov.role,
            ariaModal: ov.ariaModal,
            visible: ov.visible,
            connected: ov.connected,
            boundingRect: ov.boundingRect,
            position: ov.position,
            zIndex: ov.zIndex,
            hasBackdrop: ov.hasBackdrop,
            blocksCenter: ov.blocksCenter,
            blocksInteractiveCount: ov.blocksInteractiveCount,
            blocksTarget: ov.blocksTarget,
            confidence: ov.confidence,
            evidence: ov.evidence,
            reason: ov.reason,
            observationId,
            url: domSnapshot.url,
            title: domSnapshot.title,
          })
        );
      }
    }
    if (rejected.length > 0) {
      console.info(
        "[ZOP-OBSTACLE]",
        JSON.stringify({
          decision: "rejected_candidates",
          count: rejected.length,
          observationId,
          url: domSnapshot.url,
          title: domSnapshot.title,
          samples: rejected.slice(0, 5).map((r) => ({
            tag: r.tag,
            role: r.role,
            ariaModal: r.ariaModal,
            position: r.position,
            zIndex: r.zIndex,
            visible: r.visible,
            connected: r.connected,
            boundingRect: r.boundingRect,
            blocksCenter: r.blocksCenter,
            blocksInteractiveCount: r.blocksInteractiveCount,
            reason: r.reason,
          })),
        })
      );
    }
  }

  if (domSnapshot.url && /^https?:\/\//i.test(domSnapshot.url)) {
    session.visitedUrls.add(unwrapAndNormalizeUrl(domSnapshot.url));
  }

  // Unwrap redirect links inside repeatedItems and interactiveElements generically
  const normalizedItems = domSnapshot.repeatedItems.map((item) => {
    if (item.url) {
      return { ...item, url: unwrapAndNormalizeUrl(item.url, domSnapshot.url) };
    }
    return item;
  });
  // Discover interactive controls inside accessible same-origin iframes (and nested frames)
  const frameRegions: ObservedRegion[] = [];
  const frameInteractiveElements: InteractiveElement[] = [];
  const inaccessibleFrames: Array<{ url: string; reason: string }> = [];
  let framesInspected = 0;

  const childFrames = page.frames().filter((f) => f !== page.mainFrame() && !f.isDetached());
  for (let fIdx = 0; fIdx < childFrames.length && frameInteractiveElements.length < 48; fIdx++) {
    const childFrame = childFrames[fIdx];
    const frameUrl = childFrame.url() || "";
    if (!frameUrl || frameUrl === "about:blank") continue;
    if (frameUrl.startsWith("chrome-error://") || frameUrl.startsWith("about:neterror")) {
      inaccessibleFrames.push({
        url: frameUrl,
        reason: "Blocked or unreachable iframe (X-Frame-Options, CSP, or load error).",
      });
      continue;
    }
    const frameName = childFrame.name().trim();
    const framePath = frameName ? `f${fIdx + 1}:${frameName.slice(0, 24)}` : `f${fIdx + 1}`;
    const refPrefix = `f${fIdx + 1}_e`;

    try {
      const frameResult = (await Promise.race([
        childFrame.evaluate(
          `((OBS_ID, FRAME_PATH, REF_PREFIX) => {
          if (!document || !document.body) return { elements: [], count: 0 };
          const prior = document.querySelectorAll("[data-zop-ref], [data-zop-obs]");
          for (const p of prior) {
            p.removeAttribute("data-zop-ref");
            p.removeAttribute("data-zop-obs");
          }
          const sel = 'a[href], button, input:not([type="hidden"]), textarea, select, summary, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"]';
          const nodes = Array.from(document.querySelectorAll(sel));
          const items = [];
          let seq = 1;
          for (const el of nodes) {
            if (!(el instanceof HTMLElement)) continue;
            if (items.length >= 24) break;
            if (!el.isConnected || el.hasAttribute("hidden") || el.closest("[hidden], [aria-hidden='true']")) continue;
            const st = window.getComputedStyle(el);
            if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0 || st.pointerEvents === "none") continue;
            const r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) continue;
            const tag = el.tagName.toLowerCase();
            const isCE = Boolean(el.isContentEditable);
            const inputType = (el.getAttribute("type") || "").toLowerCase();
            const nonText = ["hidden", "checkbox", "radio", "submit", "button", "reset", "image", "file", "range", "color"];
            const editable = isCE || tag === "textarea" || (tag === "input" && nonText.indexOf(inputType) === -1) || el.getAttribute("role") === "textbox" || el.getAttribute("role") === "searchbox";
            const ref = REF_PREFIX + (seq++);
            el.setAttribute("data-zop-ref", ref);
            el.setAttribute("data-zop-obs", OBS_ID);
            let lbl = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "";
            if (!lbl && el.id) {
              const lf = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
              if (lf && lf.textContent) lbl = lf.textContent.trim();
            }
            const role = el.getAttribute("role") || (isCE ? "textbox" : tag === "a" ? "link" : tag === "button" ? "button" : tag === "textarea" ? "textbox" : tag);
            const isPwd = tag === "input" && inputType === "password";
            items.push({
              ref,
              obsId: OBS_ID,
              tag,
              role,
              type: inputType,
              label: lbl.slice(0, 80),
              text: (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 90),
              placeholder: el.getAttribute("placeholder") || undefined,
              name: el.getAttribute("name") || undefined,
              id: el.getAttribute("id") || undefined,
              href: tag === "a" ? el.href || el.getAttribute("href") || undefined : undefined,
              value: isPwd ? "[REDACTED]" : (tag === "input" || tag === "textarea" || tag === "select") ? String(el.value || "").slice(0, 120) : (isCE ? (el.innerText || "").slice(0, 120) : undefined),
              disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true") || undefined,
              editable,
              contentEditable: isCE,
              framePath: FRAME_PATH,
              frameUrl: window.location.href,
              regionId: "reg_" + FRAME_PATH,
              regionType: "iframe",
              regionLabel: FRAME_PATH,
              rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
              sourceLayer: "semantic_dom",
            });
          }
          return { elements: items, count: items.length };
        })(${JSON.stringify(observationId)}, ${JSON.stringify(framePath)}, ${JSON.stringify(refPrefix)})`
        ),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("frame_access_timeout: Frame evaluation timed out.")), 1_500)
        ),
      ])) as { elements: InteractiveElement[]; count: number };

      framesInspected++;
      if (frameResult && Array.isArray(frameResult.elements) && frameResult.elements.length > 0) {
        for (const fe of frameResult.elements) {
          frameInteractiveElements.push(fe);
        }
        frameRegions.push({
          id: `reg_${framePath}`,
          type: "iframe",
          label: `${framePath} (${frameUrl.slice(0, 50)})`,
          elementCount: frameResult.elements.length,
          framePath,
        });
      }
    } catch (frameErr) {
      const reason = frameErr instanceof Error ? frameErr.message : String(frameErr);
      inaccessibleFrames.push({
        url: frameUrl,
        reason: /cross-origin|blocked a frame|securityerror/i.test(reason)
          ? "Cross-origin iframe blocks direct DOM access."
          : reason.slice(0, 160),
      });
    }
  }

  // Accessibility tree fallback (ariaSnapshot) when semantic DOM controls are sparse
  let accessibilitySummary: string | undefined;
  const combinedCount = domSnapshot.interactiveElements.length + frameInteractiveElements.length;
  if (combinedCount < 8) {
    try {
      const snap = await page.locator("body").ariaSnapshot({ timeout: 1_200 }).catch(() => "");
      if (snap && snap.trim().length > 0) {
        accessibilitySummary = snap.trim().slice(0, 1200);
      }
    } catch {
      // Optional accessibility fallback — ignore unsupported environments
    }
  }

  const normalizedInteractive = [...domSnapshot.interactiveElements, ...frameInteractiveElements].map((el) => {
    if (el.href && /^https?:\/\//i.test(el.href)) {
      return { ...el, href: unwrapAndNormalizeUrl(el.href, domSnapshot.url) };
    }
    return el;
  });
  const normalizedPagination = domSnapshot.paginationHints.map((p) => {
    if (p.href && /^https?:\/\//i.test(p.href)) {
      return { ...p, href: unwrapAndNormalizeUrl(p.href, domSnapshot.url) };
    }
    return p;
  });

  const accessBlockedReason = detectAccessBlockedPage({
    url: domSnapshot.url,
    title: domSnapshot.title,
    visibleText: domSnapshot.visibleText,
  });
  const hasStructuredProduct = domSnapshot.structuredData.some((sd) =>
    /product/i.test(String(sd.type || ""))
  );
  const pageType = classifyPageType(
    domSnapshot.url,
    domSnapshot.title,
    domSnapshot.visibleText,
    normalizedItems.length,
    hasStructuredProduct,
    accessBlockedReason
  );

  const observation: PageObservation = {
    ...domSnapshot,
    observationId,
    capturedAt: new Date().toISOString(),
    footerElementsFiltered: domSnapshot.footerElementsFiltered ?? 0,
    interactiveElements: normalizedInteractive,
    regions: [...(domSnapshot.regions || []), ...frameRegions],
    inaccessibleFrames: inaccessibleFrames.length > 0 ? inaccessibleFrames : undefined,
    framesInspected,
    accessibilitySummary,
    repeatedItems: normalizedItems,
    paginationHints: normalizedPagination,
    accessBlockedReason,
    lastHttpStatus: session.lastHttpStatus,
    activeDialogs: [...session.activeDialogs],
    pageType,
    tabs,
    consoleErrors: [...session.consoleErrors],
    networkErrors: [...session.networkErrors],
  };

  if (isMainActivePage) {
    session.lastObservation = observation;
  }
  return observation;
}

export async function dismissBlockingOverlay(session: ManagedBrowserSession): Promise<{
  dismissed: boolean;
  action: string;
}> {
  touchSession(session);
  const page = getActivePage(session);
  const clickedLabel = await page
    .evaluate(`(() => {
      const btnRe = /\\b(accept all|accept cookies|accept|agree|allow all|got it|ok|close|dismiss|no thanks|skip|continue without)\\b/i;
      const candidates = Array.from(
        document.querySelectorAll('[aria-modal="true"] button, dialog[open] button, [role="alertdialog"] button, [role="dialog"] button, [id*="cookie"] button, [class*="cookie"] button')
      );
      for (const el of candidates) {
        if (!(el instanceof HTMLElement)) continue;
        const container = el.closest('[aria-modal="true"], dialog[open], [role="alertdialog"], [role="dialog"], [id*="cookie"], [class*="cookie"]');
        if (!container || !(container instanceof HTMLElement)) continue;
        if (container.closest('main, header, nav, aside, footer') && container.getAttribute('aria-modal') !== 'true' && container.tagName.toLowerCase() !== 'dialog') continue;
        const cst = window.getComputedStyle(container);
        const isModalContainer =
          container.getAttribute("aria-modal") === "true" ||
          (container.tagName.toLowerCase() === "dialog" && container.hasAttribute("open")) ||
          container.getAttribute("role") === "alertdialog" ||
          cst.position === "fixed";
        if (!isModalContainer) continue;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || st.pointerEvents === "none") continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const label = ((el.innerText || el.textContent || "") + " " + (el.getAttribute("aria-label") || "")).replace(/\\s+/g, " ").trim();
        if (btnRe.test(label) || label === "×" || label.toLowerCase() === "x") {
          el.click();
          return label || "close button";
        }
      }
      return null;
    })()`)
    .catch(() => null);

  if (typeof clickedLabel === "string" && clickedLabel) {
    await page.waitForTimeout(250).catch(() => {});
    return { dismissed: true, action: `Clicked "${clickedLabel}" on overlay` };
  }

  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(200).catch(() => {});
  return { dismissed: false, action: "Pressed Escape on active overlay" };
}

export interface BatchUrlInspectionResult {
  requestedUrl: string;
  finalUrl: string;
  status: number | null;
  ok: boolean;
  error?: string;
  observation?: PageObservation;
}

/**
 * Concurrently visits multiple direct product/page URLs inside real Playwright tabs
 * of the active browser context, extracts live DOM/JSON-LD/price observations, and closes
 * the worker tabs cleanly without disturbing the main active tab.
 */
export async function inspectUrlBatch(
  session: ManagedBrowserSession,
  urls: string[],
  options?: { concurrency?: number; perPageTimeoutMs?: number }
): Promise<BatchUrlInspectionResult[]> {
  const uniqueUrls: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const norm = unwrapAndNormalizeUrl(String(raw || "").trim());
    if (!norm || !/^https?:\/\//i.test(norm)) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueUrls.push(norm);
    if (uniqueUrls.length >= 6) break;
  }

  const concurrency = Math.min(Math.max(options?.concurrency ?? 5, 1), 6);
  const perPageTimeoutMs = Math.min(Math.max(options?.perPageTimeoutMs ?? 15_000, 5_000), 25_000);
  const results: BatchUrlInspectionResult[] = new Array(uniqueUrls.length);
  let cursor = 0;

  const inspectOne = async (targetUrl: string): Promise<BatchUrlInspectionResult> => {
    const check = await validateNavigationUrl(targetUrl, {
      blockPrivateNetworks: session.blockPrivateNetworks,
      appPort: session.appPort,
      allowLocalDemo: true,
    });
    if (!check.allowed || !check.normalizedUrl) {
      return {
        requestedUrl: targetUrl,
        finalUrl: targetUrl,
        status: null,
        ok: false,
        error: check.reason || `Blocked URL: ${targetUrl}`,
      };
    }

    let workerPage: Page | null = null;
    try {
      touchSession(session);
      session.suppressAutoTrackCount++;
      try {
        workerPage = await session.context.newPage();
      } finally {
        session.suppressAutoTrackCount = Math.max(0, session.suppressAutoTrackCount - 1);
      }

      const resp = await workerPage.goto(check.normalizedUrl, {
        waitUntil: "domcontentloaded",
        timeout: perPageTimeoutMs,
      });
      await workerPage.waitForLoadState("networkidle", { timeout: 800 }).catch(() => {});
      const status = resp ? resp.status() : null;
      if (status === 202) {
        const t = await workerPage.title().catch(() => "");
        if (!t) await workerPage.waitForTimeout(600).catch(() => {});
      }

      const obs = await extractPageObservation(session, workerPage, false);
      return {
        requestedUrl: targetUrl,
        finalUrl: obs.url,
        status,
        ok: true,
        observation: obs,
      };
    } catch (err) {
      return {
        requestedUrl: targetUrl,
        finalUrl: workerPage ? workerPage.url() || targetUrl : targetUrl,
        status: null,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (workerPage && !workerPage.isClosed()) {
        await workerPage.close().catch(() => {});
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, uniqueUrls.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= uniqueUrls.length) break;
      results[idx] = await inspectOne(uniqueUrls[idx]);
    }
  });

  await Promise.all(workers);
  return results;
}

function sanitizeDomRef(rawRef: string): string {
  return String(rawRef || "").replace(/[^a-zA-Z0-9_-]/g, "");
}

function resolveTargetFrame(
  page: Page,
  sanitizedRef: string,
  framePath?: string
): { frame: Frame; matchedByHint: boolean } {
  const childFrames = page.frames().filter((f) => f !== page.mainFrame() && !f.isDetached());
  const prefixMatch = sanitizedRef.match(/^f(\d+)_e\d+$/);
  if (prefixMatch) {
    const idx = Number(prefixMatch[1]) - 1;
    if (idx >= 0 && idx < childFrames.length) {
      return { frame: childFrames[idx], matchedByHint: true };
    }
  }
  if (framePath) {
    const byName = childFrames.find((f, i) => {
      const n = f.name().trim();
      const candPath = n ? `f${i + 1}:${n.slice(0, 24)}` : `f${i + 1}`;
      return candPath === framePath || n === framePath;
    });
    if (byName) return { frame: byName, matchedByHint: true };
  }
  return { frame: page.mainFrame(), matchedByHint: false };
}

function buildExpectedTargetFromObservation(
  session: ManagedBrowserSession,
  target: {
    ref?: string;
    obsId?: string;
    expectedUrl?: string;
    tag?: string;
    role?: string;
    label?: string;
    text?: string;
    href?: string;
    name?: string;
    placeholder?: string;
    inFooter?: boolean;
    expected?: ExpectedTargetFingerprint;
  }
): ExpectedTargetFingerprint {
  const fromCaller = target.expected || {};
  const fromObs =
    target.ref && session.lastObservation
      ? session.lastObservation.interactiveElements.find((el) => el.ref === target.ref)
      : undefined;

  return {
    ref: target.ref || fromCaller.ref || fromObs?.ref,
    obsId: target.obsId || fromCaller.obsId || fromObs?.obsId || session.lastObservation?.observationId,
    expectedUrl: target.expectedUrl || fromCaller.expectedUrl || session.lastObservation?.url,
    tag: target.tag || fromCaller.tag || fromObs?.tag,
    role: target.role || fromCaller.role || fromObs?.role,
    type: fromCaller.type || fromObs?.type,
    label: target.label || fromCaller.label || fromObs?.label,
    text: target.text || fromCaller.text || fromObs?.text,
    href: target.href || fromCaller.href || fromObs?.href,
    name: target.name || fromCaller.name || fromObs?.name,
    placeholder: target.placeholder || fromCaller.placeholder || fromObs?.placeholder,
    id: fromCaller.id || fromObs?.id,
    dataTestId: fromCaller.dataTestId || fromObs?.dataTestId,
    inFooter: target.inFooter ?? fromCaller.inFooter ?? fromObs?.inFooter ?? false,
    editable: fromCaller.editable ?? fromObs?.editable,
    contentEditable: fromCaller.contentEditable ?? fromObs?.contentEditable,
    regionType: fromCaller.regionType ?? fromObs?.regionType,
    framePath: fromCaller.framePath ?? fromObs?.framePath,
    inShadowDom: fromCaller.inShadowDom ?? fromObs?.inShadowDom,
  };
}

async function inspectDomRef(
  page: Page,
  sanitizedRef: string,
  framePath?: string
): Promise<ResolvedElementSnapshot> {
  if (!sanitizedRef) {
    return {
      matchCount: 0,
      connected: false,
      visible: false,
      disabled: false,
      inFooter: false,
      obsId: null,
      ref: null,
      tag: "",
      role: "",
      type: "",
      label: "",
      text: "",
      href: null,
      name: null,
      placeholder: null,
      id: null,
      dataTestId: null,
      hiddenReason: "empty_ref",
    };
  }

  const { frame } = resolveTargetFrame(page, sanitizedRef, framePath);
  const evalFn = `((ref) => {
    const matches = [];
    let foundInShadow = false;
    function collectMatches(rootNode, inShadow, depth) {
      if (!rootNode || !rootNode.querySelectorAll || depth > 8) return;
      for (const m of rootNode.querySelectorAll('[data-zop-ref="' + CSS.escape(ref) + '"]')) {
        matches.push(m);
        if (inShadow) foundInShadow = true;
      }
      for (const el of rootNode.querySelectorAll("*")) {
        if (el && el.shadowRoot) {
          collectMatches(el.shadowRoot, true, depth + 1);
        }
      }
    }
    collectMatches(document, false, 0);

    if (matches.length === 0) {
      return {
        matchCount: 0,
        connected: false,
        visible: false,
        disabled: false,
        inFooter: false,
        obsId: null,
        ref: ref,
        tag: "",
        role: "",
        type: "",
        label: "",
        text: "",
        href: null,
        name: null,
        placeholder: null,
        id: null,
        dataTestId: null,
        hiddenReason: "not_found",
      };
    }

    const el = matches[0];

    function getParentOrShadowHost(node) {
      if (!node) return null;
      if (node.parentElement) return node.parentElement;
      const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
      if (root && typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) {
        return root.host || null;
      }
      return null;
    }

    function closestAcrossShadow(node, selector) {
      let cur = node;
      let steps = 0;
      while (cur && steps < 30) {
        if (cur instanceof HTMLElement && typeof cur.closest === "function") {
          const hit = cur.closest(selector);
          if (hit) return hit;
        }
        cur = getParentOrShadowHost(cur);
        steps++;
      }
      return null;
    }

    function getHiddenReason(node) {
      if (!node || !(node instanceof HTMLElement)) return "not_html_element";
      if (!node.isConnected) return "detached";
      if (node.tagName.toLowerCase() === "input" && (node.getAttribute("type") || "").toLowerCase() === "hidden") {
        return "input_type_hidden";
      }
      if (node.hasAttribute("hidden")) return "hidden_attribute";
      if (closestAcrossShadow(node, "[hidden], [aria-hidden='true'], [inert]")) return "hidden_or_inert_ancestor";
      const st = window.getComputedStyle(node);
      if (st.display === "none") return "display_none";
      if (st.visibility === "hidden" || st.visibility === "collapse") return "visibility_hidden";
      if (st.pointerEvents === "none") return "pointer_events_none";
      if (Number(st.opacity) === 0) return "opacity_zero";
      const clip = (st.clip || "").replace(/\\s+/g, "");
      if (clip === "rect(0px,0px,0px,0px)" || clip === "rect(0,0,0,0)") return "sr_only_clip";
      const clipPath = (st.clipPath || "").toLowerCase();
      if (clipPath.includes("inset(50%") || clipPath.includes("inset(100%")) return "sr_only_clip_path";
      if (typeof node.checkVisibility === "function") {
        try {
          if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
            return "check_visibility_false";
          }
        } catch (e) {
          // Ignore unsupported option fallback
        }
      }
      let cur = getParentOrShadowHost(node);
      let depth = 0;
      while (cur && depth < 14) {
        if (cur instanceof HTMLElement) {
          const pst = window.getComputedStyle(cur);
          if (pst.display === "none") return "ancestor_display_none";
          if (pst.visibility === "hidden" || pst.visibility === "collapse") return "ancestor_visibility_hidden";
          if (Number(pst.opacity) === 0) return "ancestor_opacity_zero";
        }
        cur = getParentOrShadowHost(cur);
        depth++;
      }
      const r = node.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return "zero_or_tiny_rect";
      return null;
    }

    function getAccessibleLabel(node) {
      const aria = node.getAttribute("aria-label");
      if (aria) return aria.trim();
      const rootNode = typeof node.getRootNode === "function" ? node.getRootNode() : document;
      const labelledBy = node.getAttribute("aria-labelledby");
      if (labelledBy) {
        const parts = labelledBy
          .split(/\\s+/)
          .map(function (id) {
            const refEl =
              (rootNode && rootNode.getElementById ? rootNode.getElementById(id) : null) ||
              document.getElementById(id);
            return refEl && refEl.textContent ? refEl.textContent.trim() : "";
          })
          .filter(Boolean);
        if (parts.length > 0) return parts.join(" ").replace(/\\s+/g, " ").trim();
      }
      const id = node.getAttribute("id");
      if (id) {
        const scope = rootNode && rootNode.querySelector ? rootNode : document;
        const lbl =
          scope.querySelector('label[for="' + CSS.escape(id) + '"]') ||
          document.querySelector('label[for="' + CSS.escape(id) + '"]');
        if (lbl && lbl.textContent) return lbl.textContent.trim();
      }
      const parentLabel = closestAcrossShadow(node, "label");
      if (parentLabel && parentLabel.textContent) return parentLabel.textContent.trim().slice(0, 80);
      return (node.getAttribute("placeholder") || node.getAttribute("data-placeholder") || node.getAttribute("title") || "").trim();
    }

    const hiddenReason = getHiddenReason(el);
    const rect = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const isCE = Boolean(el.isContentEditable);
    const inputType = (el.getAttribute("type") || "").toLowerCase();
    const role = el.getAttribute("role") || (isCE ? "textbox" : tag === "a" ? "link" : tag === "button" || tag === "summary" ? "button" : tag === "textarea" ? "textbox" : tag === "select" ? "combobox" : tag);
    const footerEl = closestAcrossShadow(
      el,
      'footer, [role="contentinfo"], #footer, #footcnt, #fbar, [data-testid="footer"], [data-testid*="site-footer" i], [class*="site-footer" i], [id*="site-footer" i]'
    );
    const inFooter = Boolean(footerEl && !(footerEl.closest && footerEl.closest("main")));
    const nonText = ["hidden", "checkbox", "radio", "submit", "button", "reset", "image", "file", "range", "color"];
    const editable = isCE || tag === "textarea" || (tag === "input" && nonText.indexOf(inputType) === -1 && !el.hasAttribute("readonly")) || role === "textbox" || role === "searchbox";

    return {
      matchCount: matches.length,
      connected: el.isConnected,
      visible: hiddenReason === null,
      hiddenReason: hiddenReason,
      disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
      inFooter: inFooter,
      obsId: el.getAttribute("data-zop-obs"),
      ref: el.getAttribute("data-zop-ref"),
      tag: tag,
      role: role,
      type: inputType,
      label: getAccessibleLabel(el).slice(0, 80),
      text: (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 90),
      href: tag === "a" ? el.href || el.getAttribute("href") : null,
      name: el.getAttribute("name"),
      placeholder: el.getAttribute("placeholder") || el.getAttribute("data-placeholder"),
      id: el.getAttribute("id"),
      dataTestId: el.getAttribute("data-testid"),
      ariaExpanded: el.getAttribute("aria-expanded"),
      ariaPressed: el.getAttribute("aria-pressed"),
      ariaSelected: el.getAttribute("aria-selected"),
      checked: typeof el.checked === "boolean" ? el.checked : undefined,
      editable: editable,
      contentEditable: isCE,
      inShadowDom: foundInShadow,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  })(${JSON.stringify(sanitizedRef)})`;

  try {
    const res = (await frame.evaluate(evalFn)) as ResolvedElementSnapshot;
    if (res && framePath) {
      res.framePath = framePath;
    }
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(
      /cross-origin|blocked a frame|securityerror/i.test(msg)
        ? `frame_access_denied: Cross-origin frame prevented access to ref ${sanitizedRef}.`
        : msg
    );
    throw wrapped;
  }
}

async function computeBodyStateSnapshot(page: Page | Frame): Promise<{
  textLen: number;
  textHash: number;
  statusSignals: string;
}> {
  return page
    .evaluate(() => {
      const txt = (document.body ? document.body.innerText : "").replace(/\s+/g, " ").trim();
      let h = 2166136261;
      const sample = txt.slice(0, 6000);
      for (let i = 0; i < sample.length; i++) {
        h ^= sample.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      const statusNodes = Array.from(
        document.querySelectorAll('[role="alert"], [role="status"], [aria-live], .alert, .toast, .notification, .success, .error, .status-banner, main h1, main h2')
      );
      const signals: string[] = [];
      for (const sn of statusNodes) {
        if (!(sn instanceof HTMLElement)) continue;
        const st = window.getComputedStyle(sn);
        if (st.display === "none" || st.visibility === "hidden") continue;
        const t = (sn.innerText || sn.textContent || "").replace(/\s+/g, " ").trim();
        if (t && t.length >= 4 && t.length <= 200 && !signals.includes(t)) signals.push(t);
        if (signals.length >= 8) break;
      }
      return {
        textLen: txt.length,
        textHash: h >>> 0,
        statusSignals: signals.join("|"),
      };
    })
    .catch(() => ({ textLen: 0, textHash: 0, statusSignals: "" }));
}

async function checkClickInterception(
  locator: Locator
): Promise<{ intercepted: boolean; blockerDesc?: string; x?: number; y?: number }> {
  return locator
    .evaluate((node) => {
      const el = node as HTMLElement;
      const rect = el.getBoundingClientRect();
      const vpW = window.innerWidth || 1280;
      const vpH = window.innerHeight || 720;
      if (rect.width < 2 || rect.height < 2) return { intercepted: false };
      const cx = Math.round(rect.left + rect.width / 2);
      const cy = Math.round(rect.top + rect.height / 2);
      if (cx < 0 || cy < 0 || cx > vpW || cy > vpH) return { intercepted: false };

      let hit: Element | null = document.elementFromPoint(cx, cy);
      let shadowHops = 0;
      while (hit && hit.shadowRoot && shadowHops < 6) {
        const innerHit = hit.shadowRoot.elementFromPoint(cx, cy);
        if (!innerHit || innerHit === hit) break;
        hit = innerHit;
        shadowHops++;
      }

      if (!hit) return { intercepted: false };

      let related = false;
      let cur: Node | null = hit;
      let depth = 0;
      while (cur && depth < 40) {
        if (cur === el || (cur instanceof Element && el.contains(cur))) {
          related = true;
          break;
        }
        const parent: Node | null = cur.parentNode;
        if (parent) {
          cur = parent;
        } else {
          const root: Node | null = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
          cur = root && typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot ? root.host : null;
        }
        depth++;
      }
      if (!related && hit instanceof HTMLElement && hit.contains(el)) {
        related = true;
      }

      if (related) return { intercepted: false };

      const blockerTag = hit.tagName.toLowerCase();
      const blockerRole = hit.getAttribute("role") || blockerTag;
      const blockerText = (hit.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60);
      const blockerId = hit.id ? `#${hit.id}` : "";
      return {
        intercepted: true,
        x: cx,
        y: cy,
        blockerDesc: `<${blockerTag}${blockerId}> role=${blockerRole}${blockerText ? ` "${blockerText}"` : ""}`,
      };
    })
    .catch(() => ({ intercepted: false }));
}

async function resolveValidatedRefForAction(
  session: ManagedBrowserSession,
  page: Page,
  phase: DomRefDebugEntry["phase"],
  expected: ExpectedTargetFingerprint,
  options?: { allowFooter?: boolean }
): Promise<{
  locator: Locator;
  frame: Frame;
  resolvedRef: string;
  actualSnapshot: ResolvedElementSnapshot;
  resolutionMethod: DomRefDebugEntry["resolutionMethod"];
  fallbackUsed: boolean;
  refreshedObservation?: PageObservation;
  debugEntry: DomRefDebugEntry;
}> {
  const sanitized = sanitizeDomRef(expected.ref || "");
  const liveUrl = page.url();
  const initialSnapshot = await inspectDomRef(page, sanitized, expected.framePath);

  const initialValidation = validateResolvedElement(expected, initialSnapshot, {
    checkObsId: true,
    checkUrl: true,
    currentUrl: liveUrl,
    allowFooter: options?.allowFooter,
  });

  if (initialValidation.ok) {
    if (initialSnapshot.disabled) {
      const disabledEntry: DomRefDebugEntry = {
        timestamp: new Date().toISOString(),
        phase,
        ref: expected.ref || null,
        obsId: expected.obsId || null,
        currentObsId: initialSnapshot.obsId,
        url: liveUrl,
        expectedTarget: expected,
        actualTarget: initialSnapshot,
        resolutionMethod: "direct_ref",
        fallbackUsed: false,
        reason: "disabled_element: Target element is disabled.",
      };
      recordDomRefDebug(session, disabledEntry, true);
      throw new DomRefMismatchError({
        message: `Ref ${expected.ref || "(none)"} resolved to a disabled element and was not activated.`,
        ref: expected.ref || null,
        reason: disabledEntry.reason,
        expectedTarget: expected,
        actualTarget: initialSnapshot,
        debugEntry: disabledEntry,
      });
    }

    const okEntry: DomRefDebugEntry = {
      timestamp: new Date().toISOString(),
      phase,
      ref: expected.ref || null,
      obsId: expected.obsId || null,
      currentObsId: initialSnapshot.obsId,
      url: liveUrl,
      expectedTarget: expected,
      actualTarget: initialSnapshot,
      resolutionMethod: "direct_ref",
      fallbackUsed: false,
      reason: "validated",
    };
    recordDomRefDebug(session, okEntry, false);
    const { frame: targetFrame } = resolveTargetFrame(page, sanitized, expected.framePath);
    return {
      locator: targetFrame.locator(`[data-zop-ref="${sanitized}"]`),
      frame: targetFrame,
      resolvedRef: sanitized,
      actualSnapshot: initialSnapshot,
      resolutionMethod: "direct_ref",
      fallbackUsed: false,
      debugEntry: okEntry,
    };
  }

  // Validation failed — NEVER silently click a mismatched/stale/hidden/duplicate element.
  const mismatchEntry: DomRefDebugEntry = {
    timestamp: new Date().toISOString(),
    phase: "validate",
    ref: expected.ref || null,
    obsId: expected.obsId || null,
    currentObsId: initialSnapshot.obsId,
    url: liveUrl,
    expectedTarget: expected,
    actualTarget: initialSnapshot,
    resolutionMethod: "unresolved",
    fallbackUsed: false,
    reason: initialValidation.reason,
  };
  recordDomRefDebug(session, mismatchEntry, true);

  // Refresh DOM observation to clear stale refs and generate fresh unique refs.
  const refreshedObs = await extractPageObservation(session, page, true);

  // Attempt safe fallback re-resolution using role/name, text, href, and stable attributes.
  const fallbackMatch = selectSafeFallbackCandidate(expected, refreshedObs.interactiveElements, {
    baseUrl: refreshedObs.url,
    allowFooter: options?.allowFooter,
  });

  if (fallbackMatch && !fallbackMatch.ambiguous) {
    const fbRef = sanitizeDomRef(fallbackMatch.candidate.ref);
    const fbFramePath = fallbackMatch.candidate.framePath || expected.framePath;
    const fbSnapshot = await inspectDomRef(page, fbRef, fbFramePath);
    const fbValidation = validateResolvedElement(
      { ...expected, ref: fbRef, obsId: refreshedObs.observationId, framePath: fbFramePath },
      fbSnapshot,
      {
        checkObsId: true,
        checkUrl: false,
        currentUrl: refreshedObs.url,
        allowFooter: options?.allowFooter,
        requireStrongTextMatch: true,
      }
    );

    if (fbValidation.ok && !fbSnapshot.disabled) {
      const fbEntry: DomRefDebugEntry = {
        timestamp: new Date().toISOString(),
        phase: "fallback",
        ref: expected.ref || null,
        obsId: expected.obsId || null,
        currentObsId: refreshedObs.observationId || null,
        url: refreshedObs.url,
        expectedTarget: expected,
        actualTarget: fbSnapshot,
        resolutionMethod: fallbackMatch.method,
        fallbackUsed: true,
        reason: `Recovered stale/mismatched ref (${initialValidation.reason}) via ${fallbackMatch.method} -> ${fbRef} (score=${fallbackMatch.score.toFixed(2)})`,
      };
      recordDomRefDebug(session, fbEntry, true);
      const { frame: fbFrame } = resolveTargetFrame(page, fbRef, fbFramePath);
      return {
        locator: fbFrame.locator(`[data-zop-ref="${fbRef}"]`),
        frame: fbFrame,
        resolvedRef: fbRef,
        actualSnapshot: fbSnapshot,
        resolutionMethod: fallbackMatch.method,
        fallbackUsed: true,
        refreshedObservation: refreshedObs,
        debugEntry: fbEntry,
      };
    }

    const failedFbEntry: DomRefDebugEntry = {
      timestamp: new Date().toISOString(),
      phase: "fallback",
      ref: expected.ref || null,
      obsId: expected.obsId || null,
      currentObsId: refreshedObs.observationId || null,
      url: refreshedObs.url,
      expectedTarget: expected,
      actualTarget: fbSnapshot,
      resolutionMethod: "unresolved",
      fallbackUsed: false,
      reason: `Fallback candidate ${fbRef} failed live validation: ${fbValidation.reason}`,
    };
    recordDomRefDebug(session, failedFbEntry, true);
    throw new DomRefMismatchError({
      message: `Ref ${expected.ref || "(none)"} was stale or mismatched (${initialValidation.reason}), and fallback validation failed (${fbValidation.reason}). DOM refreshed with new observation ${refreshedObs.observationId}.`,
      ref: expected.ref || null,
      reason: failedFbEntry.reason,
      expectedTarget: expected,
      actualTarget: initialSnapshot,
      debugEntry: failedFbEntry,
      refreshedObservation: refreshedObs,
    });
  }

  const finalReason = fallbackMatch?.ambiguous
    ? `ambiguous_fallback_match: Multiple visible elements matched intended target after refreshing DOM (${initialValidation.reason}).`
    : `no_safe_fallback: ${initialValidation.reason}`;

  const failEntry: DomRefDebugEntry = {
    timestamp: new Date().toISOString(),
    phase: "fallback",
    ref: expected.ref || null,
    obsId: expected.obsId || null,
    currentObsId: refreshedObs.observationId || null,
    url: refreshedObs.url,
    expectedTarget: expected,
    actualTarget: initialSnapshot,
    resolutionMethod: "unresolved",
    fallbackUsed: false,
    reason: finalReason,
  };
  recordDomRefDebug(session, failEntry, true);
  throw new DomRefMismatchError({
    message: `Blocked unsafe action on ref ${expected.ref || "(none)"}: ${finalReason}. DOM has been refreshed (${refreshedObs.observationId}); re-select the target from the updated observation.`,
    ref: expected.ref || null,
    reason: finalReason,
    expectedTarget: expected,
    actualTarget: initialSnapshot,
    debugEntry: failEntry,
    refreshedObservation: refreshedObs,
  });
}

export interface ClickElementTarget {
  ref?: string;
  text?: string;
  role?: string;
  label?: string;
  href?: string;
  tag?: string;
  name?: string;
  obsId?: string;
  expectedUrl?: string;
  allowFooter?: boolean;
  expected?: ExpectedTargetFingerprint;
}

export interface ClickElementResult {
  clicked: string;
  url: string;
  title: string;
  outcomeVerified: boolean;
  outcomeSignals: string[];
  resolutionMethod: DomRefDebugEntry["resolutionMethod"];
  fallbackUsed: boolean;
  resolvedRef?: string;
  refreshedObservation?: PageObservation;
  expectedTarget?: ExpectedTargetFingerprint;
  actualTarget?: Partial<ResolvedElementSnapshot>;
  debugEntry?: DomRefDebugEntry;
}

export async function clickElement(
  session: ManagedBrowserSession,
  target: ClickElementTarget,
  timeoutMs = 8_000
): Promise<ClickElementResult> {
  touchSession(session);
  const page = getActivePage(session);
  const expected = buildExpectedTargetFromObservation(session, target);

  let locator: Locator;
  let label = "";
  let resolutionMethod: DomRefDebugEntry["resolutionMethod"] = "direct_ref";
  let fallbackUsed = false;
  let resolvedRef: string | undefined;
  let resolvedFramePath: string | undefined = expected.framePath;
  let actualSnapshot: ResolvedElementSnapshot | null = null;
  let refreshedObservation: PageObservation | undefined;

  if (target.ref) {
    const resolved = await resolveValidatedRefForAction(session, page, "validate", expected, {
      allowFooter: target.allowFooter,
    });
    locator = resolved.locator;
    resolvedRef = resolved.resolvedRef;
    actualSnapshot = resolved.actualSnapshot;
    resolvedFramePath = actualSnapshot.framePath || resolvedFramePath;
    resolutionMethod = resolved.resolutionMethod;
    fallbackUsed = resolved.fallbackUsed;
    refreshedObservation = resolved.refreshedObservation;
    const descName = (actualSnapshot.label || actualSnapshot.text || "").slice(0, 60);
    label = fallbackUsed
      ? `ref=${target.ref}->${resolvedRef} (${actualSnapshot.role}${descName ? ` "${descName}"` : ""})`
      : `ref=${resolvedRef} (${actualSnapshot.role}${descName ? ` "${descName}"` : ""})`;
  } else if (target.role && target.text) {
    // Prefer fresh non-footer visible match from current observation when possible
    const obs = await extractPageObservation(session, page, true);
    refreshedObservation = obs;
    const matched = selectSafeFallbackCandidate(
      { role: target.role, text: target.text, label: target.label || target.text, href: target.href },
      obs.interactiveElements,
      { baseUrl: obs.url, allowFooter: target.allowFooter }
    );
    if (matched && !matched.ambiguous) {
      resolvedRef = sanitizeDomRef(matched.candidate.ref);
      resolvedFramePath = matched.candidate.framePath;
      actualSnapshot = await inspectDomRef(page, resolvedRef, resolvedFramePath);
      const { frame: tFrame } = resolveTargetFrame(page, resolvedRef, resolvedFramePath);
      locator = tFrame.locator(`[data-zop-ref="${resolvedRef}"]`);
      resolutionMethod = "direct_role_name";
      label = `role=${target.role} name="${target.text}" (ref=${resolvedRef})`;
    } else if (matched?.ambiguous) {
      const entry: DomRefDebugEntry = {
        timestamp: new Date().toISOString(),
        phase: "validate",
        ref: null,
        obsId: obs.observationId || null,
        currentObsId: obs.observationId || null,
        url: obs.url,
        expectedTarget: expected,
        actualTarget: null,
        resolutionMethod: "unresolved",
        fallbackUsed: false,
        reason: `ambiguous_role_name_match: Multiple visible elements matched role=${target.role} name="${target.text}".`,
      };
      recordDomRefDebug(session, entry, true);
      throw new DomRefMismatchError({
        message: entry.reason,
        ref: null,
        reason: entry.reason,
        expectedTarget: expected,
        actualTarget: null,
        debugEntry: entry,
        refreshedObservation: obs,
      });
    } else {
      const rawLocator = page.getByRole(target.role as Parameters<Page["getByRole"]>[0], {
        name: target.text,
        exact: false,
      });
      const count = await rawLocator.count();
      if (count === 0) {
        const entry: DomRefDebugEntry = {
          timestamp: new Date().toISOString(),
          phase: "validate",
          ref: null,
          obsId: obs.observationId || null,
          currentObsId: obs.observationId || null,
          url: obs.url,
          expectedTarget: expected,
          actualTarget: null,
          resolutionMethod: "unresolved",
          fallbackUsed: false,
          reason: `role_name_not_found: No visible non-footer element matched role=${target.role} name="${target.text}".`,
        };
        recordDomRefDebug(session, entry, true);
        throw new DomRefMismatchError({
          message: entry.reason,
          ref: null,
          reason: entry.reason,
          expectedTarget: expected,
          actualTarget: null,
          debugEntry: entry,
          refreshedObservation: obs,
        });
      }
      // Explicitly verify the chosen locator element is visible and not in footer unless allowed
      const meta = await rawLocator.first().evaluate((node) => {
        const el = node as HTMLElement;
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const footer = el.closest('footer, [role="contentinfo"], #footer, #footcnt, #fbar');
        return {
          visible: el.isConnected && st.display !== "none" && st.visibility !== "hidden" && r.width >= 2 && r.height >= 2,
          inFooter: Boolean(footer && !footer.closest("main")),
          tag: el.tagName.toLowerCase(),
          text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 90),
        };
      });
      if (!meta.visible || (meta.inFooter && !target.allowFooter)) {
        const reason = !meta.visible ? "hidden_element" : "unexpected_footer_element";
        const entry: DomRefDebugEntry = {
          timestamp: new Date().toISOString(),
          phase: "validate",
          ref: null,
          obsId: obs.observationId || null,
          currentObsId: obs.observationId || null,
          url: obs.url,
          expectedTarget: expected,
          actualTarget: { visible: meta.visible, inFooter: meta.inFooter, tag: meta.tag, text: meta.text },
          resolutionMethod: "unresolved",
          fallbackUsed: false,
          reason: `${reason}: Refused to click non-visible or footer element matching role=${target.role} name="${target.text}".`,
        };
        recordDomRefDebug(session, entry, true);
        throw new DomRefMismatchError({
          message: entry.reason,
          ref: null,
          reason: entry.reason,
          expectedTarget: expected,
          actualTarget: entry.actualTarget,
          debugEntry: entry,
          refreshedObservation: obs,
        });
      }
      locator = rawLocator.first();
      resolutionMethod = "direct_role_name";
      label = `role=${target.role} name="${target.text}"`;
    }
  } else if (target.text) {
    const obs = await extractPageObservation(session, page, true);
    refreshedObservation = obs;
    const matched = selectSafeFallbackCandidate(
      { text: target.text, label: target.label || target.text, href: target.href },
      obs.interactiveElements,
      { baseUrl: obs.url, allowFooter: target.allowFooter }
    );
    if (matched && !matched.ambiguous) {
      resolvedRef = sanitizeDomRef(matched.candidate.ref);
      resolvedFramePath = matched.candidate.framePath;
      actualSnapshot = await inspectDomRef(page, resolvedRef, resolvedFramePath);
      const { frame: tFrame } = resolveTargetFrame(page, resolvedRef, resolvedFramePath);
      locator = tFrame.locator(`[data-zop-ref="${resolvedRef}"]`);
      resolutionMethod = "direct_text";
      label = `text="${target.text}" (ref=${resolvedRef})`;
    } else if (matched?.ambiguous) {
      const entry: DomRefDebugEntry = {
        timestamp: new Date().toISOString(),
        phase: "validate",
        ref: null,
        obsId: obs.observationId || null,
        currentObsId: obs.observationId || null,
        url: obs.url,
        expectedTarget: expected,
        actualTarget: null,
        resolutionMethod: "unresolved",
        fallbackUsed: false,
        reason: `ambiguous_text_match: Multiple visible elements matched text="${target.text}".`,
      };
      recordDomRefDebug(session, entry, true);
      throw new DomRefMismatchError({
        message: entry.reason,
        ref: null,
        reason: entry.reason,
        expectedTarget: expected,
        actualTarget: null,
        debugEntry: entry,
        refreshedObservation: obs,
      });
    } else {
      const rawLocator = page.getByText(target.text, { exact: false });
      const count = await rawLocator.count();
      let chosenIdx = -1;
      for (let i = 0; i < Math.min(count, 10); i++) {
        const probe = await rawLocator
          .nth(i)
          .evaluate((node) => {
            const el = node as HTMLElement;
            const st = window.getComputedStyle(el);
            const r = el.getBoundingClientRect();
            const footer = el.closest('footer, [role="contentinfo"], #footer, #footcnt, #fbar');
            return {
              visible: el.isConnected && st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) > 0 && r.width >= 2 && r.height >= 2,
              inFooter: Boolean(footer && !footer.closest("main")),
            };
          })
          .catch(() => ({ visible: false, inFooter: false }));
        if (probe.visible && (!probe.inFooter || target.allowFooter)) {
          chosenIdx = i;
          break;
        }
      }
      if (chosenIdx === -1) {
        const entry: DomRefDebugEntry = {
          timestamp: new Date().toISOString(),
          phase: "validate",
          ref: null,
          obsId: obs.observationId || null,
          currentObsId: obs.observationId || null,
          url: obs.url,
          expectedTarget: expected,
          actualTarget: null,
          resolutionMethod: "unresolved",
          fallbackUsed: false,
          reason: `text_not_found_visible: No visible non-footer element matched text="${target.text}".`,
        };
        recordDomRefDebug(session, entry, true);
        throw new DomRefMismatchError({
          message: entry.reason,
          ref: null,
          reason: entry.reason,
          expectedTarget: expected,
          actualTarget: null,
          debugEntry: entry,
          refreshedObservation: obs,
        });
      }
      locator = rawLocator.nth(chosenIdx);
      resolutionMethod = "direct_text";
      label = `text="${target.text}"`;
    }
  } else {
    throw new Error("click requires either 'ref' or 'text'.");
  }

  // Capture pre-click state for click outcome verification (including child iframe when targeted)
  const targetFrameForBody: Page | Frame = resolvedFramePath
    ? resolveTargetFrame(page, resolvedRef || "", resolvedFramePath).frame
    : page;
  const beforeUrl = page.url();
  const beforeTitle = await page.title().catch(() => "");
  const beforeTabCount = session.pages.filter((p) => !p.isClosed()).length;
  const beforeDlCount = session.trackedDownloads.length;
  const beforeDialogCount = session.activeDialogs.length;
  const beforeBody = await computeBodyStateSnapshot(page);
  const beforeTargetFrameBody =
    targetFrameForBody !== page ? await computeBodyStateSnapshot(targetFrameForBody) : null;
  const beforeExpanded = actualSnapshot?.ariaExpanded ?? null;
  const beforePressed = actualSnapshot?.ariaPressed ?? null;
  const beforeSelected = actualSnapshot?.ariaSelected ?? null;
  const beforeChecked = actualSnapshot?.checked;

  await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => {});
  // Re-verify visibility after scrolling without forcing clicks through overlays
  const postScrollCount = await locator.count();
  if (postScrollCount !== 1 && resolvedRef) {
    const entry: DomRefDebugEntry = {
      timestamp: new Date().toISOString(),
      phase: "validate",
      ref: resolvedRef,
      obsId: expected.obsId || null,
      currentObsId: session.lastObservation?.observationId || null,
      url: page.url(),
      expectedTarget: expected,
      actualTarget: actualSnapshot,
      resolutionMethod: "unresolved",
      fallbackUsed,
      reason: `post_scroll_count_mismatch: Expected 1 element for ref=${resolvedRef}, found ${postScrollCount}.`,
    };
    recordDomRefDebug(session, entry, true);
    throw new DomRefMismatchError({
      message: entry.reason,
      ref: resolvedRef,
      reason: entry.reason,
      expectedTarget: expected,
      actualTarget: actualSnapshot,
      debugEntry: entry,
    });
  }

  // Verify the element center is not obscured by a covering overlay/popup before clicking
  const hitCheck = await checkClickInterception(locator);
  if (hitCheck.intercepted) {
    const err = new Error(
      `click_intercepted: Target ${label} at (${hitCheck.x}, ${hitCheck.y}) is obscured by ${hitCheck.blockerDesc || "another element"}. Dismiss the obstructing overlay or scroll clear instead of force-clicking.`
    ) as Error & { kind?: string };
    err.kind = "click_intercepted";
    throw err;
  }

  const looksLikeNavOrSubmit = Boolean(
    actualSnapshot?.href ||
      expected.href ||
      (actualSnapshot?.type || "").toLowerCase() === "submit" ||
      (expected.type || "").toLowerCase() === "submit" ||
      /\b(go|search|submit|continue|next|sign\s*in|apply|find)\b/i.test(
        `${actualSnapshot?.label || ""} ${actualSnapshot?.text || ""} ${expected.label || ""} ${expected.text || ""}`
      )
  );
  await locator.click({ timeout: timeoutMs });
  const settled = await waitForPageSettle(session, 4_500, {
    beforeUrl,
    beforeTitle,
    beforeTextLen: beforeBody.textLen,
    expectNavigation: looksLikeNavOrSubmit,
  });
  const activePage = getActivePage(session);
  if (settled.url && /^https?:\/\//i.test(settled.url)) {
    session.visitedUrls.add(unwrapAndNormalizeUrl(settled.url));
  }

  // Verify the actual click outcome via URL, title, tabs, downloads, dialogs, DOM content, or element state
  const outcomeSignals: string[] = [];
  if (normalizeComparableUrl(settled.url) !== normalizeComparableUrl(beforeUrl) || settled.url !== beforeUrl) {
    outcomeSignals.push(`url_changed:${settled.url}`);
  }
  if (settled.title && settled.title !== beforeTitle) {
    outcomeSignals.push(`title_changed:${settled.title.slice(0, 80)}`);
  }
  const afterTabCount = session.pages.filter((p) => !p.isClosed()).length;
  if (afterTabCount !== beforeTabCount || activePage !== page) {
    outcomeSignals.push(`tab_changed:${beforeTabCount}->${afterTabCount}`);
  }
  if (session.trackedDownloads.length > beforeDlCount) {
    outcomeSignals.push("download_started");
  }
  if (session.activeDialogs.length > beforeDialogCount) {
    outcomeSignals.push("dialog_opened");
  }

  const afterBody = await computeBodyStateSnapshot(activePage);
  if (afterBody.statusSignals && afterBody.statusSignals !== beforeBody.statusSignals) {
    outcomeSignals.push("status_signal_changed");
  }
  if (afterBody.textHash !== beforeBody.textHash || Math.abs(afterBody.textLen - beforeBody.textLen) >= 20) {
    outcomeSignals.push("dom_content_changed");
  }
  if (beforeTargetFrameBody && targetFrameForBody !== page && activePage === page) {
    const afterFrameBody = await computeBodyStateSnapshot(targetFrameForBody);
    if (
      afterFrameBody.textHash !== beforeTargetFrameBody.textHash ||
      afterFrameBody.statusSignals !== beforeTargetFrameBody.statusSignals ||
      afterFrameBody.textLen !== beforeTargetFrameBody.textLen
    ) {
      outcomeSignals.push("frame_dom_content_changed");
    }
  }

  if (resolvedRef && activePage === page) {
    const afterTarget = await inspectDomRef(activePage, resolvedRef, resolvedFramePath).catch(() => null);
    if (!afterTarget || afterTarget.matchCount === 0 || !afterTarget.connected) {
      if (outcomeSignals.length === 0) {
        outcomeSignals.push("target_removed_or_replaced");
      }
    } else if (
      afterTarget.ariaExpanded !== beforeExpanded ||
      afterTarget.ariaPressed !== beforePressed ||
      afterTarget.ariaSelected !== beforeSelected ||
      (beforeChecked !== undefined && afterTarget.checked !== beforeChecked)
    ) {
      outcomeSignals.push("element_state_changed");
    }
  }

  const outcomeVerified = outcomeSignals.length > 0;
  const verifyEntry: DomRefDebugEntry = {
    timestamp: new Date().toISOString(),
    phase: "click_verify",
    ref: target.ref || resolvedRef || null,
    obsId: expected.obsId || null,
    currentObsId: session.lastObservation?.observationId || null,
    url: settled.url,
    expectedTarget: expected,
    actualTarget: actualSnapshot,
    resolutionMethod,
    fallbackUsed,
    reason: outcomeVerified
      ? `click_verified: ${outcomeSignals.join(", ")}`
      : "click_unverified: No URL, title, tab, download, dialog, DOM content, or control state change detected.",
    outcomeVerified,
    outcomeSignals,
  };
  recordDomRefDebug(session, verifyEntry, !outcomeVerified);

  return {
    clicked: label,
    url: settled.url,
    title: settled.title,
    outcomeVerified,
    outcomeSignals,
    resolutionMethod,
    fallbackUsed,
    resolvedRef,
    refreshedObservation,
    expectedTarget: expected,
    actualTarget: actualSnapshot || undefined,
    debugEntry: verifyEntry,
  };
}

export async function hoverElement(
  session: ManagedBrowserSession,
  target: ClickElementTarget,
  timeoutMs = 8_000
): Promise<{
  hovered: string;
  resolvedRef?: string;
  url: string;
  title: string;
  refreshedObservation: PageObservation;
}> {
  touchSession(session);
  const page = getActivePage(session);
  const expected = buildExpectedTargetFromObservation(session, target);
  let locator: Locator;
  let resolvedRef: string | undefined;
  let label = "";

  if (target.ref) {
    const resolved = await resolveValidatedRefForAction(session, page, "validate", expected, {
      allowFooter: target.allowFooter,
    });
    locator = resolved.locator;
    resolvedRef = resolved.resolvedRef;
    const desc = (resolved.actualSnapshot.label || resolved.actualSnapshot.text || "").slice(0, 50);
    label = `ref=${resolvedRef}${desc ? ` ("${desc}")` : ""}`;
  } else if (target.text || target.label) {
    const obs = await extractPageObservation(session, page, true);
    const matched = selectSafeFallbackCandidate(
      { role: target.role, text: target.text, label: target.label || target.text },
      obs.interactiveElements,
      { baseUrl: obs.url, allowFooter: target.allowFooter }
    );
    if (!matched || matched.ambiguous) {
      throw new DomRefMismatchError({
        message: matched?.ambiguous
          ? `Ambiguous hover target matching "${target.text || target.label}".`
          : `No visible hover target matched "${target.text || target.label}".`,
        ref: null,
        reason: matched?.ambiguous ? "ambiguous_target" : "element_not_found",
        expectedTarget: expected,
        actualTarget: null,
        debugEntry: {
          timestamp: new Date().toISOString(),
          phase: "validate",
          ref: null,
          obsId: obs.observationId || null,
          currentObsId: obs.observationId || null,
          url: obs.url,
          expectedTarget: expected,
          actualTarget: null,
          resolutionMethod: "unresolved",
          fallbackUsed: false,
          reason: matched?.ambiguous ? "ambiguous_target" : "element_not_found",
        },
        refreshedObservation: obs,
      });
    }
    resolvedRef = sanitizeDomRef(matched.candidate.ref);
    const { frame: tFrame } = resolveTargetFrame(page, resolvedRef, matched.candidate.framePath);
    locator = tFrame.locator(`[data-zop-ref="${resolvedRef}"]`);
    label = `ref=${resolvedRef} ("${matched.candidate.text || matched.candidate.label}")`;
  } else {
    throw new Error("hover requires either 'ref', 'label', or 'text'.");
  }

  await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => {});
  await locator.hover({ timeout: timeoutMs });
  await page.waitForTimeout(260);
  const refreshedObservation = await extractPageObservation(session, page, true);
  return {
    hovered: label,
    resolvedRef,
    url: refreshedObservation.url,
    title: refreshedObservation.title,
    refreshedObservation,
  };
}

export interface FillElementTarget {
  ref?: string;
  label?: string;
  placeholder?: string;
  text?: string;
  role?: string;
  name?: string;
  value: string;
  obsId?: string;
  expectedUrl?: string;
  clearFirst?: boolean;
}

export interface FillElementResult {
  filled: string;
  fallbackUsed?: boolean;
  autoRecoveredTarget?: boolean;
  resolvedRef?: string;
  fillMethod: "standard_fill" | "contenteditable_insert";
  verified: boolean;
  valuePreview?: string;
  refreshedObservation?: PageObservation;
}

export async function fillElement(
  session: ManagedBrowserSession,
  target: FillElementTarget,
  timeoutMs = 8_000
): Promise<FillElementResult> {
  touchSession(session);
  const page = getActivePage(session);
  let locator: Locator;
  let desc = "";
  let fallbackUsed = false;
  let autoRecoveredTarget = false;
  let resolvedRef: string | undefined;
  let actualSnapshot: ResolvedElementSnapshot | null = null;
  let refreshedObservation: PageObservation | undefined;
  let isPasswordField = false;

  if (target.ref) {
    const expected = buildExpectedTargetFromObservation(session, {
      ref: target.ref,
      label: target.label,
      placeholder: target.placeholder,
      text: target.text,
      role: target.role,
      name: target.name,
      obsId: target.obsId,
      expectedUrl: target.expectedUrl,
    });
    const resolved = await resolveValidatedRefForAction(session, page, "fill", expected);
    locator = resolved.locator;
    resolvedRef = resolved.resolvedRef;
    actualSnapshot = resolved.actualSnapshot;
    fallbackUsed = resolved.fallbackUsed;
    refreshedObservation = resolved.refreshedObservation;
    isPasswordField =
      actualSnapshot.tag === "input" && actualSnapshot.type.toLowerCase() === "password";
    desc = fallbackUsed ? `ref=${target.ref}->${resolvedRef}` : `ref=${resolvedRef}`;
  } else {
    // Re-observe fresh DOM (including contenteditable, role=textbox, shadow DOM, and same-origin iframes)
    const freshObs = await extractPageObservation(session, page, true);
    refreshedObservation = freshObs;
    const candidate = inferEditableTargetCandidate(freshObs.interactiveElements, {
      label: target.label,
      placeholder: target.placeholder,
      text: target.text,
      name: target.name,
      role: target.role,
      focusedElementRef: freshObs.focusedElementRef,
    });

    if (candidate.element) {
      const candEl = candidate.element;
      const expected = buildExpectedTargetFromObservation(session, {
        ref: candEl.ref,
        obsId: freshObs.observationId,
        expectedUrl: freshObs.url,
        tag: candEl.tag,
        role: candEl.role,
        label: candEl.label,
        text: candEl.text,
        name: candEl.name,
        placeholder: candEl.placeholder,
        expected: {
          framePath: candEl.framePath,
          inShadowDom: candEl.inShadowDom,
          editable: candEl.editable,
          contentEditable: candEl.contentEditable,
        },
      });
      const resolved = await resolveValidatedRefForAction(session, page, "fill", expected);
      locator = resolved.locator;
      resolvedRef = resolved.resolvedRef;
      actualSnapshot = resolved.actualSnapshot;
      autoRecoveredTarget = true;
      isPasswordField =
        actualSnapshot.tag === "input" && actualSnapshot.type.toLowerCase() === "password";
      desc = `auto-resolved ref=${resolvedRef} (${candidate.reason})`;
    } else if (target.label) {
      // Secondary Playwright label/placeholder lookup before failing cleanly
      const byLabel = page.getByLabel(target.label, { exact: false });
      const labelCount = await byLabel.count();
      const byPlaceholder =
        labelCount === 0 ? page.getByPlaceholder(target.label, { exact: false }) : null;
      const phCount = byPlaceholder ? await byPlaceholder.count() : 0;
      const raw = labelCount > 0 ? byLabel.first() : phCount > 0 && byPlaceholder ? byPlaceholder.first() : null;
      if (raw && (await raw.isVisible().catch(() => false)) && !(await raw.isDisabled().catch(() => false))) {
        locator = raw;
        desc = labelCount > 0 ? `label="${target.label}"` : `placeholder="${target.label}"`;
      } else {
        const expected = buildExpectedTargetFromObservation(session, {
          label: target.label,
          placeholder: target.placeholder,
          text: target.text,
          role: target.role,
        });
        throw new DomRefMismatchError({
          message: `fill failed (${candidate.reason}): No visible editable element matched label "${target.label}". DOM refreshed (${freshObs.observationId}).`,
          ref: null,
          reason: candidate.ambiguousCandidates.length > 0 ? "ambiguous_target" : "missing_target",
          expectedTarget: expected,
          actualTarget: null,
          debugEntry: {
            timestamp: new Date().toISOString(),
            phase: "fill",
            ref: null,
            obsId: target.obsId || null,
            currentObsId: freshObs.observationId || null,
            url: freshObs.url,
            expectedTarget: expected,
            actualTarget: null,
            resolutionMethod: "unresolved",
            fallbackUsed: false,
            reason: candidate.reason,
          },
          refreshedObservation: freshObs,
        });
      }
    } else {
      const expected = buildExpectedTargetFromObservation(session, {
        placeholder: target.placeholder,
        text: target.text,
        role: target.role,
        name: target.name,
      });
      throw new DomRefMismatchError({
        message: `fill requires either 'ref' or 'label' (${candidate.reason}). DOM refreshed (${freshObs.observationId}) — select a valid editable ref or label/placeholder.`,
        ref: null,
        reason: candidate.ambiguousCandidates.length > 0 ? "ambiguous_target" : "missing_target",
        expectedTarget: expected,
        actualTarget: null,
        debugEntry: {
          timestamp: new Date().toISOString(),
          phase: "fill",
          ref: null,
          obsId: target.obsId || null,
          currentObsId: freshObs.observationId || null,
          url: freshObs.url,
          expectedTarget: expected,
          actualTarget: null,
          resolutionMethod: "unresolved",
          fallbackUsed: false,
          reason: candidate.reason,
        },
        refreshedObservation: freshObs,
      });
    }
  }

  await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => {});

  const meta = await locator
    .evaluate((node) => {
      const el = node as HTMLElement;
      const tag = el.tagName.toLowerCase();
      const role = (el.getAttribute("role") || "").toLowerCase();
      const inputType = (el.getAttribute("type") || "").toLowerCase();
      const isCE = Boolean(el.isContentEditable);
      const isNativeTextControl = tag === "input" || tag === "textarea";
      const currentText = isNativeTextControl
        ? (el as HTMLInputElement | HTMLTextAreaElement).value || ""
        : (el.innerText || el.textContent || "");
      return {
        tag,
        role,
        inputType,
        isCE,
        isNativeTextControl,
        hasCurrentText: currentText.trim().length > 0,
      };
    })
    .catch(() => ({
      tag: actualSnapshot?.tag || "input",
      role: actualSnapshot?.role || "textbox",
      inputType: actualSnapshot?.type || "text",
      isCE: Boolean(actualSnapshot?.contentEditable),
      isNativeTextControl: actualSnapshot?.tag === "input" || actualSnapshot?.tag === "textarea",
      hasCurrentText: true,
    }));

  if (meta.inputType === "password") {
    isPasswordField = true;
  }

  let fillMethod: FillElementResult["fillMethod"] = "standard_fill";

  if (meta.isCE || !meta.isNativeTextControl) {
    fillMethod = "contenteditable_insert";
    await locator.click({ timeout: timeoutMs });
    if (target.clearFirst !== false && meta.hasCurrentText) {
      await page.keyboard.press("ControlOrMeta+a").catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
    }
    if (target.value.length > 0) {
      await page.keyboard.insertText(target.value);
    }
  } else {
    await locator.fill(target.value, { timeout: timeoutMs });
  }

  // Verify the entered text actually took effect on the control
  const readValue = async (): Promise<string> => {
    if (meta.isNativeTextControl) {
      return await locator.inputValue({ timeout: 2_000 }).catch(() => "");
    }
    return await locator
      .evaluate((node) => {
        const el = node as HTMLElement;
        return (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      })
      .catch(() => "");
  };

  let observedValue = await readValue();
  const normalizedTarget = target.value.replace(/\s+/g, " ").trim();
  let verified =
    normalizedTarget.length === 0
      ? observedValue.trim().length === 0
      : observedValue.includes(normalizedTarget) ||
        observedValue.trim() === normalizedTarget ||
        (fillMethod === "standard_fill" && observedValue.length > 0);

  // Single bounded recovery if first fill didn't persist (e.g., focus guard or JS-controlled field)
  if (!verified && normalizedTarget.length > 0) {
    await locator.click({ timeout: timeoutMs }).catch(() => {});
    if (target.clearFirst !== false) {
      await page.keyboard.press("ControlOrMeta+a").catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
    }
    await page.keyboard.insertText(target.value);
    observedValue = await readValue();
    verified =
      observedValue.includes(normalizedTarget) ||
      observedValue.trim() === normalizedTarget ||
      observedValue.trim().length > 0;
  }

  if (!verified && normalizedTarget.length > 0) {
    const err = new Error(
      `fill_failed: Target ${desc} did not accept the entered value (observed "${isPasswordField ? "[REDACTED]" : observedValue.slice(0, 60)}").`
    ) as Error & { kind?: string };
    err.kind = "fill_failed";
    throw err;
  }

  return {
    filled: desc,
    fallbackUsed,
    autoRecoveredTarget,
    resolvedRef,
    fillMethod,
    verified,
    valuePreview: isPasswordField ? "[REDACTED]" : observedValue.slice(0, 80),
    refreshedObservation,
  };
}

export async function selectOption(
  session: ManagedBrowserSession,
  target: { ref?: string; label?: string; value: string; obsId?: string; expectedUrl?: string },
  timeoutMs = 8_000
): Promise<{ selected: string; fallbackUsed?: boolean; resolvedRef?: string }> {
  touchSession(session);
  const page = getActivePage(session);
  let locator: Locator;
  let fallbackUsed = false;
  let resolvedRef: string | undefined;
  let targetTag = "select";

  if (target.ref) {
    const expected = buildExpectedTargetFromObservation(session, {
      ref: target.ref,
      label: target.label,
      obsId: target.obsId,
      expectedUrl: target.expectedUrl,
    });
    const resolved = await resolveValidatedRefForAction(session, page, "select", expected);
    locator = resolved.locator;
    resolvedRef = resolved.resolvedRef;
    fallbackUsed = resolved.fallbackUsed;
    targetTag = resolved.actualSnapshot.tag.toLowerCase();
  } else if (target.label) {
    locator = page.getByLabel(target.label, { exact: false }).first();
    targetTag = await locator.evaluate((n) => n.tagName.toLowerCase()).catch(() => "select");
  } else {
    throw new Error("select requires either 'ref' or 'label'.");
  }

  await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => {});

  if (targetTag === "select") {
    try {
      await locator.selectOption(target.value, { timeout: timeoutMs });
    } catch {
      await locator.selectOption({ label: target.value }, { timeout: timeoutMs });
    }
    return { selected: target.value, fallbackUsed, resolvedRef };
  }

  // Custom ARIA combobox / listbox trigger: click trigger then choose visible option matching value
  await locator.click({ timeout: timeoutMs });
  await page.waitForTimeout(200);
  const opt = page
    .locator('[role="option"], [role="menuitem"], [role="listbox"] li')
    .filter({ hasText: target.value })
    .first();
  if ((await opt.count()) === 0) {
    const err = new Error(`select_failed: No visible option matching "${target.value}" appeared after opening control.`) as Error & { kind?: string };
    err.kind = "select_failed";
    throw err;
  }
  await opt.click({ timeout: timeoutMs });
  return { selected: target.value, fallbackUsed, resolvedRef };
}

export async function setCheckbox(
  session: ManagedBrowserSession,
  target: { ref: string; checked: boolean; obsId?: string; expectedUrl?: string },
  timeoutMs = 8_000
): Promise<{ ref: string; checked: boolean; fallbackUsed?: boolean }> {
  touchSession(session);
  const page = getActivePage(session);
  const expected = buildExpectedTargetFromObservation(session, {
    ref: target.ref,
    obsId: target.obsId,
    expectedUrl: target.expectedUrl,
  });
  const resolved = await resolveValidatedRefForAction(session, page, "check", expected);
  await resolved.locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => {});

  const tag = resolved.actualSnapshot.tag.toLowerCase();
  const role = resolved.actualSnapshot.role.toLowerCase();
  if (tag === "input" && (resolved.actualSnapshot.type === "checkbox" || resolved.actualSnapshot.type === "radio")) {
    await resolved.locator.setChecked(target.checked, { timeout: timeoutMs });
  } else {
    // Support custom ARIA switch / checkbox / radio controls safely
    const currentAriaChecked = await resolved.locator
      .getAttribute("aria-checked")
      .catch(() => null);
    const isCurrentlyChecked = currentAriaChecked === "true";
    if (isCurrentlyChecked !== target.checked || role === "radio") {
      await resolved.locator.click({ timeout: timeoutMs });
    }
  }
  return { ref: resolved.resolvedRef, checked: target.checked, fallbackUsed: resolved.fallbackUsed };
}

export async function scrollPage(
  session: ManagedBrowserSession,
  direction: "down" | "up" | "top" | "bottom",
  amount = 600
): Promise<{ scrollY: number; scrollHeight: number }> {
  touchSession(session);
  const page = getActivePage(session);
  return page.evaluate(
    ({ dir, px }) => {
      if (dir === "top") window.scrollTo(0, 0);
      else if (dir === "bottom") window.scrollTo(0, document.body.scrollHeight);
      else if (dir === "up") window.scrollBy(0, -px);
      else window.scrollBy(0, px);
      return {
        scrollY: Math.round(window.scrollY),
        scrollHeight: Math.round(document.body.scrollHeight),
      };
    },
    { dir: direction, px: Math.min(Math.max(amount, 100), 3000) }
  );
}

export async function waitInPage(
  session: ManagedBrowserSession,
  options: { ms?: number; text?: string }
): Promise<string> {
  touchSession(session);
  const page = getActivePage(session);
  if (options.text) {
    await page.getByText(options.text, { exact: false }).first().waitFor({ timeout: 10_000 });
    return `Waited for text "${options.text}"`;
  }
  const ms = Math.min(Math.max(options.ms ?? 1000, 100), 8000);
  await page.waitForTimeout(ms);
  return `Waited ${ms}ms`;
}

export async function pressKeyWithOutcome(
  session: ManagedBrowserSession,
  key: string
): Promise<{
  description: string;
  previousUrl: string;
  url: string;
  title: string;
  urlChanged: boolean;
  domChanged: boolean;
}> {
  touchSession(session);
  const page = getActivePage(session);
  const previousUrl = page.url();
  const beforeTitle = await page.title().catch(() => "");
  const beforeBody = await computeBodyStateSnapshot(page);
  await page.keyboard.press(key);
  if (key === "Enter" || key === " ") {
    const settled = await waitForPageSettle(session, 4_500, {
      beforeUrl: previousUrl,
      beforeTitle,
      beforeTextLen: beforeBody.textLen,
      expectNavigation: key === "Enter",
    });
    const active = getActivePage(session);
    const afterBody = await computeBodyStateSnapshot(active);
    const domChanged =
      afterBody.textHash !== beforeBody.textHash ||
      Math.abs(afterBody.textLen - beforeBody.textLen) >= 20 ||
      afterBody.statusSignals !== beforeBody.statusSignals;
    if (settled.url && /^https?:\/\//i.test(settled.url)) {
      session.visitedUrls.add(unwrapAndNormalizeUrl(settled.url));
    }
    const description = settled.urlChanged
      ? `Pressed key ${key} -> navigated from ${previousUrl} to ${settled.url} ("${settled.title}")`
      : domChanged
        ? `Pressed key ${key} -> page content updated at ${settled.url} ("${settled.title}")`
        : `Pressed key ${key} (now at ${settled.url})`;
    return {
      description,
      previousUrl,
      url: settled.url,
      title: settled.title,
      urlChanged: settled.urlChanged,
      domChanged,
    };
  }
  await page.waitForTimeout(200);
  const active = getActivePage(session);
  const url = active.url();
  const title = await active.title().catch(() => "");
  if (url && /^https?:\/\//i.test(url)) {
    session.visitedUrls.add(unwrapAndNormalizeUrl(url));
  }
  return {
    description: `Pressed key ${key} (now at ${url})`,
    previousUrl,
    url,
    title,
    urlChanged: normalizeComparableUrl(url) !== normalizeComparableUrl(previousUrl),
    domChanged: false,
  };
}

export async function pressKey(
  session: ManagedBrowserSession,
  key: string
): Promise<string> {
  const res = await pressKeyWithOutcome(session, key);
  return res.description;
}

export async function searchOnEngine(
  session: ManagedBrowserSession,
  query: string,
  engine: "yahoo" | "bing" | "duckduckgo" | "google" = "yahoo",
  timeoutMs = 20_000
): Promise<{ url: string; title: string; status: number | null; engine: string }> {
  const q = query.trim();
  if (!q) throw new Error("web_search requires a non-empty query.");
  const encoded = encodeURIComponent(q);

  const engineUrls: Record<"yahoo" | "bing" | "duckduckgo" | "google", string> = {
    yahoo: `https://search.yahoo.com/search?p=${encoded}`,
    bing: `https://www.bing.com/search?q=${encoded}`,
    duckduckgo: `https://html.duckduckgo.com/html/?q=${encoded}`,
    google: `https://www.google.com/search?q=${encoded}`,
  };

  // Prefer reliable discovery engines (Yahoo / DDG HTML) and fall back if empty or blocked
  const order: Array<"yahoo" | "bing" | "duckduckgo" | "google"> =
    engine === "yahoo"
      ? ["yahoo", "duckduckgo"]
      : engine === "duckduckgo"
        ? ["duckduckgo", "yahoo"]
        : engine === "bing"
          ? ["bing", "yahoo", "duckduckgo"]
          : ["google", "yahoo", "duckduckgo"];

  let lastResult: { url: string; title: string; status: number | null; engine: string } | null = null;
  for (const eng of order) {
    try {
      const nav = await navigatePage(session, engineUrls[eng], timeoutMs);
      const active = getActivePage(session);
      await active.waitForTimeout(150).catch(() => {});
      const curUrl = active.url();
      const curTitle = await active.title().catch(() => "");
      const probe = await active
        .evaluate(() => ({
          snippet: (document.body?.innerText || "").slice(0, 600),
          resultCount: document.querySelectorAll(
            "div.algo, ol.searchCenterMiddle > li, ol#b_results > li.b_algo, .result, .results_links, #rso a h3"
          ).length,
        }))
        .catch(() => ({ snippet: "", resultCount: 0 }));
      const blockedOrEmpty =
        (nav.status !== null && nav.status >= 400) ||
        /\/sorry\/|\/challenge|\/_bv\/|captcha|home-error\/418/i.test(curUrl) ||
        /robot check|unusual traffic|attention required/i.test(curTitle) ||
        /if this persists, please email us/i.test(probe.snippet) ||
        probe.resultCount === 0;
      lastResult = { url: curUrl, title: curTitle, status: nav.status, engine: eng };
      if (!blockedOrEmpty) {
        return lastResult;
      }
    } catch {
      // Try next fallback search engine
    }
  }
  if (!lastResult) {
    throw new Error("All web search engines failed to load.");
  }
  return lastResult;
}

export async function scrollAndCollectPage(
  session: ManagedBrowserSession,
  maxScrolls = 5
): Promise<{ scrollsPerformed: number; finalScrollY: number; scrollHeight: number }> {
  touchSession(session);
  const page = getActivePage(session);
  const limit = Math.min(Math.max(Math.floor(maxScrolls), 1), 10);
  let prevHeight = 0;
  let scrollsPerformed = 0;
  let finalScrollY = 0;
  let finalHeight = 0;

  for (let i = 0; i < limit; i++) {
    const metrics = await page.evaluate(() => {
      window.scrollBy(0, Math.max(window.innerHeight * 0.85, 650));
      return {
        scrollY: Math.round(window.scrollY),
        scrollHeight: Math.round(document.body.scrollHeight),
      };
    });
    scrollsPerformed++;
    finalScrollY = metrics.scrollY;
    finalHeight = metrics.scrollHeight;
    await page.waitForTimeout(800);
    const afterHeight = await page.evaluate(() => Math.round(document.body.scrollHeight));
    finalHeight = afterHeight;
    if (afterHeight <= prevHeight && i >= 1 && finalScrollY + 900 >= afterHeight) {
      break;
    }
    prevHeight = afterHeight;
  }
  return { scrollsPerformed, finalScrollY, scrollHeight: finalHeight };
}

export async function extractStructuredData(
  session: ManagedBrowserSession,
  mode: "auto" | "tables" | "lists" | "text" = "auto"
): Promise<Array<Record<string, unknown>>> {
  const obs = await observePage(session);
  const records: Array<Record<string, unknown>> = [];
  const nowIso = new Date().toISOString();

  if (mode === "auto") {
    const productJsonLd = obs.structuredData.filter((sd) =>
      /product/i.test(String(sd.type || ""))
    );
    if (productJsonLd.length > 0 && obs.pageType === "detail") {
      for (const sd of productJsonLd) {
        const offers = Array.isArray(sd.offers) ? sd.offers : [];
        const firstOffer = (offers[0] || {}) as Record<string, unknown>;
        records.push({
          name: String(sd.name || obs.title || ""),
          current_price: String(firstOffer.price || obs.metaTags["product:price:amount"] || ""),
          currency: String(firstOffer.priceCurrency || obs.metaTags["product:price:currency"] || ""),
          availability: String(firstOffer.availability || obs.metaTags["product:availability"] || ""),
          description: String(sd.description || obs.metaTags.description || ""),
          rating: String(sd.rating || ""),
          review_count: String(sd.reviewCount || ""),
          product_url: unwrapAndNormalizeUrl(
            String(firstOffer.url || sd.url || obs.canonicalUrl || obs.url)
          ),
          source_url: obs.url,
          verification_status: "partial",
          collected_at: nowIso,
        });
      }
      return records;
    }
  }

  if ((mode === "auto" || mode === "tables") && obs.tables.length > 0) {
    const largest = [...obs.tables].sort((a, b) => b.rowCount - a.rowCount)[0];
    for (const row of largest.rows) {
      records.push({ ...row, source_url: obs.url, collected_at: nowIso, _source_url: obs.url });
    }
    return records;
  }

  if ((mode === "auto" || mode === "lists") && obs.repeatedItems.length > 0) {
    for (const item of obs.repeatedItems) {
      records.push({
        name: item.title || "",
        current_price: item.price || "",
        original_price: item.original_price || "",
        discount: item.discount || "",
        rating: item.rating || "",
        review_count: item.reviews || "",
        availability: item.availability || "",
        product_url: item.url ? unwrapAndNormalizeUrl(item.url, obs.url) : "",
        description: item.text || "",
        source_url: obs.url,
        verification_status: "unverified",
        collected_at: nowIso,
        _source_url: obs.url,
      });
    }
    return records;
  }

  if (mode === "text" || records.length === 0) {
    records.push({
      name: obs.title,
      product_url: obs.canonicalUrl || obs.url,
      source_url: obs.url,
      content: obs.visibleText.slice(0, 2000),
      collected_at: nowIso,
    });
  }

  return records;
}

export async function captureScreenshotPng(
  session: ManagedBrowserSession,
  screenshotsDir: string,
  taskId: string,
  stepIndex: number,
  timeoutMs = 10_000
): Promise<{ filename: string; publicPath: string; base64: string; buffer: Buffer; mimeType: string }> {
  touchSession(session);
  const page = getActivePage(session);
  const pngBuffer = await page.screenshot({
    type: "png",
    fullPage: false,
    timeout: timeoutMs,
  });

  let buffer = pngBuffer;
  let ext = "png";
  let mimeType = "image/png";

  // Optimize oversized PNGs into high-quality JPEG when noticeably smaller (<70%) so Firestore chunks stay compact
  if (pngBuffer.length > 390 * 1024) {
    try {
      const jpegBuffer = await page.screenshot({
        type: "jpeg",
        quality: 85,
        fullPage: false,
        timeout: timeoutMs,
      });
      if (jpegBuffer.length > 0 && jpegBuffer.length < pngBuffer.length * 0.7) {
        buffer = jpegBuffer;
        ext = "jpg";
        mimeType = "image/jpeg";
      }
    } catch {
      // Keep original PNG if JPEG optimization capture fails
    }
  }

  session.lastPreviewBuffer = buffer;
  session.lastPreviewAt = Date.now();
  const taskDir = path.join(screenshotsDir, taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const filename = `${stepIndex}-${Date.now()}.${ext}`;
  const filePath = path.join(taskDir, filename);
  fs.writeFileSync(filePath, buffer);
  return {
    filename,
    publicPath: `/api/tasks/${encodeURIComponent(taskId)}/screenshots/${encodeURIComponent(filename)}`,
    base64: buffer.toString("base64"),
    buffer,
    mimeType,
  };
}

export async function captureLivePreviewBuffer(
  session: ManagedBrowserSession
): Promise<Buffer> {
  touchSession(session);
  const now = Date.now();
  if (session.lastPreviewBuffer && session.lastPreviewAt && now - session.lastPreviewAt < 750) {
    return session.lastPreviewBuffer;
  }
  if (session.previewInFlight) {
    return session.previewInFlight;
  }
  const page = getActivePage(session);
  const capturePromise = page
    .screenshot({
      type: "png",
      fullPage: false,
      animations: "disabled",
      timeout: 12_000,
    })
    .then((buf) => {
      session.lastPreviewBuffer = buf;
      session.lastPreviewAt = Date.now();
      return buf;
    })
    .catch((err) => {
      if (session.lastPreviewBuffer) {
        return session.lastPreviewBuffer;
      }
      throw err;
    })
    .finally(() => {
      session.previewInFlight = null;
    });
  session.previewInFlight = capturePromise;
  return capturePromise;
}

export async function executeManualAction(
  session: ManagedBrowserSession,
  action: {
    type: "click_xy" | "type" | "press" | "goto" | "scroll" | "back" | "reload";
    x?: number;
    y?: number;
    text?: string;
    key?: string;
    url?: string;
    deltaY?: number;
  }
): Promise<{ url: string; title: string }> {
  touchSession(session);
  const page = getActivePage(session);
  if (action.type === "click_xy" && typeof action.x === "number" && typeof action.y === "number") {
    await page.mouse.click(action.x, action.y);
    await page.waitForTimeout(250);
    return waitForPageSettle(session, 4_000);
  } else if (action.type === "type" && typeof action.text === "string") {
    await page.keyboard.type(action.text);
  } else if (action.type === "press" && typeof action.key === "string") {
    await page.keyboard.press(action.key);
    await page.waitForTimeout(150);
    if (action.key === "Enter" || action.key === " ") {
      return waitForPageSettle(session, 4_000);
    }
  } else if (action.type === "goto" && typeof action.url === "string") {
    await navigatePage(session, action.url);
    return waitForPageSettle(session, 4_000);
  } else if (action.type === "scroll") {
    await page.mouse.wheel(0, action.deltaY ?? 500);
  } else if (action.type === "back") {
    await page.goBack({ waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
    return waitForPageSettle(session, 3_000);
  } else if (action.type === "reload") {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
    return waitForPageSettle(session, 3_000);
  }
  const activePage = getActivePage(session);
  const url = activePage.url();
  if (url && /^https?:\/\//i.test(url)) {
    session.visitedUrls.add(unwrapAndNormalizeUrl(url));
  }
  session.lastPreviewAt = 0;
  return { url, title: await activePage.title().catch(() => "") };
}
