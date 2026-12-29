import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  BrowserLockError,
  closeBrowserSession,
  connectExternalEdgeCdp,
  createBrowserSession,
  getPersistentSessionForOwner,
  reconnectPersistentBrowser,
  releaseBrowserSession,
  setKeepBrowserOpen,
} from "../server/browserController.ts";
import { detectInstalledLocalBrowsers } from "../server/browserRuntimes/localBrowserRuntime.ts";
import {
  getRuntimeConfig,
  isSystemDefaultBrowserProfile,
  resolveBrowserCdpUrl,
} from "../server/runtimeConfig.ts";
import {
  applyEnv,
  createTempProfileDir,
  getCdpLaunchArgs,
  logTestBrowserDiagnostics,
  removeDirSafely,
  resolveTestBrowserConfig,
  restoreEnv,
  snapshotEnv,
} from "./testBrowserConfig.ts";

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not determine free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

async function startFixtureServer(): Promise<{ server: http.Server; url: string; port: number }> {
  const server = http.createServer((req, res) => {
    if (req.url === "/set-login") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": "zop_session=logged_in_user_42; Path=/; Max-Age=86400; SameSite=Lax",
      });
      res.end(`<!doctype html><html><head><title>Login Fixture</title></head><body>
        <div id="status">signed-in</div>
        <script>localStorage.setItem("zop_demo_token", "tok_persist_999");</script>
      </body></html>`);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Z-Operator Video Fixture</title></head><body>
      <h1 id="player-title">Live Playback Fixture</h1>
      <div id="player-state" data-playing="true">playing</div>
      <div id="cookie-echo">${String(req.headers.cookie || "")}</div>
    </body></html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return { server, url: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

async function waitForCdpReady(cdpUrl: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cdpUrl}/json/version`);
      if (res.ok) {
        const json = (await res.json()) as { Browser?: string };
        return json.Browser || "unknown";
      }
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`CDP endpoint ${cdpUrl} did not become ready within ${timeoutMs}ms`);
}

async function runUnitConfigAndSafetyTests(): Promise<void> {
  // 1. Default personal Edge/Chrome profile directories must be blocked
  const blockedSamples = [
    path.join("C:", "Users", "alice", "AppData", "Local", "Microsoft", "Edge", "User Data"),
    path.join("C:", "Users", "alice", "AppData", "Local", "Google", "Chrome", "User Data"),
    path.join(os.homedir(), ".config", "microsoft-edge"),
    path.join(os.homedir(), ".config", "google-chrome"),
    path.join(os.homedir(), "Library", "Application Support", "Microsoft Edge"),
    path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome"),
  ];
  for (const sample of blockedSamples) {
    assert.equal(
      isSystemDefaultBrowserProfile(sample),
      true,
      `Expected personal default profile to be blocked: ${sample}`
    );
  }

  // Dedicated Z-Operator profiles must be allowed
  assert.equal(
    isSystemDefaultBrowserProfile(path.join(os.tmpdir(), "z-operator-edge-profile")),
    false
  );
  assert.equal(
    isSystemDefaultBrowserProfile(path.resolve("data", "browser-profile", "z-operator-edge")),
    false
  );

  // 2. Loopback-only CDP URL validation
  assert.equal(resolveBrowserCdpUrl("http://127.0.0.1:9222"), "http://127.0.0.1:9222");
  assert.equal(resolveBrowserCdpUrl("http://localhost:9333"), "http://localhost:9333");
  assert.equal(resolveBrowserCdpUrl("http://[::1]:9222"), "http://[::1]:9222");
  assert.throws(() => resolveBrowserCdpUrl("http://0.0.0.0:9222"), /loopback/i);
  assert.throws(() => resolveBrowserCdpUrl("http://192.168.1.50:9222"), /loopback/i);
  assert.throws(() => resolveBrowserCdpUrl("https://evil.example.com:9222"), /loopback/i);
  assert.throws(() => resolveBrowserCdpUrl("file:///etc/passwd"), /http|loopback/i);

  // 3. Cloud mode must always stay ephemeral and disable CDP attach
  withEnv(
    {
      ZOP_EXECUTION_MODE: "cloud",
      ZOP_PERSISTENT_BROWSER: "true",
      ZOP_BROWSER_CDP_ENABLED: "true",
    },
    () => {
      const cfg = getRuntimeConfig();
      assert.equal(cfg.executionMode, "cloud");
      assert.equal(cfg.persistentBrowser, false);
      assert.equal(cfg.browserCdpEnabled, false);
      assert.equal(cfg.browserHeadless, true);
    }
  );

  // 4. Local mode defaults to persistent visible browser with loopback CDP disabled until opted in
  withEnv(
    {
      ZOP_EXECUTION_MODE: "local",
      ZOP_BROWSER_RUNTIME: "local_edge",
      ZOP_PERSISTENT_BROWSER: undefined,
      ZOP_BROWSER_HEADLESS: undefined,
      ZOP_BROWSER_CDP_ENABLED: undefined,
    },
    () => {
      const cfg = getRuntimeConfig();
      assert.equal(cfg.executionMode, "local");
      assert.equal(cfg.persistentBrowser, true);
      assert.equal(cfg.browserHeadless, false);
      assert.equal(cfg.browserCdpEnabled, false);
    }
  );

  console.log("UNIT_PERSISTENT_CONFIG_AND_SAFETY_OK");
}

async function runPlaywrightLifecycleTests(): Promise<void> {
  const tempRoot = createTempProfileDir("zop-persist-test-");
  const profileDir = path.join(tempRoot, "dedicated-profile");
  const externalProfileDir = path.join(tempRoot, "external-cdp-profile");
  const ownerId = `test-owner-${Date.now()}`;
  const envSnap = snapshotEnv();
  const fixture = await startFixtureServer();
  let externalProc: ChildProcess | null = null;

  try {
    // --- A. Verify Cloud Mode Remains Ephemeral & Unchanged ---
    applyEnv({
      ZOP_EXECUTION_MODE: "cloud",
      ZOP_BROWSER_RUNTIME: "cloud_chromium",
      ZOP_BROWSER_HEADLESS: undefined,
      ZOP_PERSISTENT_BROWSER: undefined,
      ZOP_BROWSER_USER_DATA_DIR: undefined,
      ZOP_BROWSER_EXECUTABLE_PATH: undefined,
      ZOP_BROWSER_CDP_ENABLED: "false",
    });
    const cloudCfg = getRuntimeConfig();
    assert.equal(cloudCfg.executionMode, "cloud");
    assert.equal(cloudCfg.persistentBrowser, false);
    assert.equal(cloudCfg.browserRuntime, "cloud_chromium");
    assert.equal(cloudCfg.browserHeadless, true);
    assert.equal(cloudCfg.browserCdpEnabled, false);

    if (process.platform === "linux") {
      const cloudSession = await createBrowserSession({
        ownerId: `${ownerId}-cloud`,
        taskId: "cloud-task-1",
        blockPrivateNetworks: false,
        appPort: 3000,
      });
      assert.equal(cloudSession.persistent, false);
      assert.equal(cloudSession.ownership, "ephemeral_cloud");
      const cloudRelease = await releaseBrowserSession(cloudSession.id, "cloud-task-1");
      assert.equal(cloudRelease.keptOpen, false);
      assert.equal(cloudRelease.status, "closed");
      assert.equal(getPersistentSessionForOwner(`${ownerId}-cloud`), null);
      console.log("CLOUD_EPHEMERAL_UNCHANGED_OK");
    } else {
      console.log(
        `[test-config:persistentBrowserLifecycle] platform=${process.platform}: verifying cloud_chromium platform guard (Linux-only binary cannot launch on ${process.platform}).`
      );
      await assert.rejects(
        () =>
          createBrowserSession({
            ownerId: `${ownerId}-cloud`,
            taskId: "cloud-task-1",
            blockPrivateNetworks: false,
            appPort: 3000,
          }),
        /only supported on Linux/i
      );
      console.log("CLOUD_PLATFORM_GUARD_VERIFIED_OK");
    }

    // --- B. Local Persistent Mode Lifecycle ---
    const localConfig = await resolveTestBrowserConfig({
      persistentBrowser: true,
      profileDir,
    });
    applyEnv(localConfig.envVars);
    logTestBrowserDiagnostics("persistentBrowserLifecycle", localConfig, profileDir);

    // Task 1 opens YouTube-like playback fixture + sets persistent login cookie & localStorage
    const s1 = await createBrowserSession({
      ownerId,
      taskId: "task-1",
      blockPrivateNetworks: false,
      appPort: 3000,
    });
    assert.equal(s1.persistent, true);
    assert.equal(s1.ownership, "managed_persistent");
    assert.equal(s1.activeTaskId, "task-1");
    assert.equal(path.resolve(s1.profileDir || ""), path.resolve(profileDir));

    const p1 = s1.pages[0];
    await p1.goto(`${fixture.url}/set-login`, { waitUntil: "domcontentloaded" });
    await p1.goto(`${fixture.url}/watch?v=demo123`, { waitUntil: "domcontentloaded" });
    const playingBefore = await p1.getAttribute("#player-state", "data-playing");
    assert.equal(playingBefore, "true");

    // Task 1 completes -> lock released, browser & tab stay OPEN and idle
    const rel1 = await releaseBrowserSession(s1.id, "task-1");
    assert.equal(rel1.released, true);
    assert.equal(rel1.keptOpen, true);
    assert.equal(rel1.status, "idle");
    assert.equal(s1.activeTaskId, null);
    assert.equal(p1.isClosed(), false, "Open playback tab must remain open after task completion");
    assert.match(p1.url(), /watch\?v=demo123/);

    // Task 2 reuses the exact same session & context, gets a NEW tab, and keeps Task 1's tab untouched
    const s2 = await createBrowserSession({
      ownerId,
      taskId: "task-2",
      blockPrivateNetworks: false,
      appPort: 3000,
    });
    assert.equal(s2.id, s1.id, "Subsequent task must reuse the same persistent session");
    assert.equal(s2.context, s1.context, "Subsequent task must reuse the same BrowserContext");
    assert.equal(s2.activeTaskId, "task-2");
    assert.equal(p1.isClosed(), false, "Task 1 tab must remain open");
    assert.match(p1.url(), /watch\?v=demo123/, "Task 1 tab must remain untouched at its URL");
    const p2 = s2.pages[s2.activePageIndex];
    assert.notEqual(p2, p1, "New task must receive a separate dedicated tab");
    await p2.goto(`${fixture.url}/watch?v=task2`, { waitUntil: "domcontentloaded" });
    const cookieText = await p2.textContent("#cookie-echo");
    assert.match(String(cookieText || ""), /zop_session=logged_in_user_42/);
    const token = await p2.evaluate(`localStorage.getItem("zop_demo_token")`);
    assert.equal(token, "tok_persist_999");

    // Concurrent Task 3 while Task 2 holds the lock must fail cleanly with BrowserLockError
    await assert.rejects(
      () =>
        createBrowserSession({
          ownerId,
          taskId: "task-3-concurrent",
          blockPrivateNetworks: false,
          appPort: 3000,
        }),
      (err: unknown) => err instanceof BrowserLockError && err.activeTaskId === "task-2"
    );
    console.log("REUSE_AND_CONCURRENCY_LOCK_OK");

    // Simulate failure / cancel release -> still stays open while keepBrowserOpen=true
    const rel2 = await releaseBrowserSession(s2.id, "task-2");
    assert.equal(rel2.keptOpen, true);
    assert.equal(rel2.status, "idle");
    assert.equal(p1.isClosed(), false);
    assert.equal(p2.isClosed(), false);

    // Explicit Close Browser closes context cleanly
    const explicitClose = await closeBrowserSession(s2.id, "closed");
    assert.equal(explicitClose.closed, true);
    assert.equal(explicitClose.disconnectedOnly, false);
    assert.equal(getPersistentSessionForOwner(ownerId), null);

    // Reconnect Browser relaunches with dedicated profile and preserves login cookie
    const sReconnected = await reconnectPersistentBrowser({
      ownerId,
      blockPrivateNetworks: false,
      appPort: 3000,
    });
    assert.notEqual(sReconnected.id, s1.id);
    await sReconnected.pages[0].goto(`${fixture.url}/watch?v=after-reconnect`, {
      waitUntil: "domcontentloaded",
    });
    const cookieAfterRestart = await sReconnected.pages[0].textContent("#cookie-echo");
    assert.match(
      String(cookieAfterRestart || ""),
      /zop_session=logged_in_user_42/,
      "Persistent profile cookie must survive explicit close and reconnect"
    );
    console.log("CLOSE_RECONNECT_COOKIE_PERSISTENCE_OK");

    // Simulate browser crash (close underlying context directly) -> dead session cleared -> recover
    await sReconnected.context.close();
    assert.equal(getPersistentSessionForOwner(ownerId), null);
    const sRecovered = await reconnectPersistentBrowser({
      ownerId,
      blockPrivateNetworks: false,
      appPort: 3000,
    });
    assert.equal(sRecovered.status, "idle");
    await sRecovered.pages[0].goto(`${fixture.url}/watch?v=after-crash`, {
      waitUntil: "domcontentloaded",
    });
    const cookieAfterCrash = await sRecovered.pages[0].textContent("#cookie-echo");
    assert.match(String(cookieAfterCrash || ""), /zop_session=logged_in_user_42/);
    console.log("CRASH_RECOVERY_OK");

    // Test Keep Browser Open = false -> release closes cleanly
    setKeepBrowserOpen(sRecovered.id, false);
    const sCloseOnRelease = await createBrowserSession({
      ownerId,
      taskId: "task-close-on-release",
      blockPrivateNetworks: false,
      appPort: 3000,
    });
    const relClosed = await releaseBrowserSession(sCloseOnRelease.id, "task-close-on-release");
    assert.equal(relClosed.keptOpen, false);
    assert.equal(relClosed.status, "closed");
    assert.equal(getPersistentSessionForOwner(ownerId), null);
    console.log("KEEP_OPEN_TOGGLE_OK");

    // --- C. External Loopback CDP Attach & Non-Destructive Disconnect ---
    const cdpPort = await getFreePort();
    const cdpUrl = `http://127.0.0.1:${cdpPort}`;
    fs.mkdirSync(externalProfileDir, { recursive: true });
    const cdpExecPath =
      localConfig.executablePath ||
      detectInstalledLocalBrowsers().find((b) =>
        process.platform === "win32" ? b.browser === "edge" : true
      )?.path ||
      null;
    assert(
      cdpExecPath && fs.existsSync(cdpExecPath),
      `Expected a concrete browser executable path for external CDP attach test on ${process.platform}. Set ZOP_BROWSER_EXECUTABLE_PATH if installed in a non-standard location.`
    );
    const cdpArgs = getCdpLaunchArgs({
      cdpPort,
      profileDir: externalProfileDir,
      headless: localConfig.headless,
    });
    console.log(
      `[test-config:persistentBrowserLifecycle:cdp] launching ${cdpExecPath} on ${cdpUrl} (headless=${localConfig.headless})`
    );
    externalProc = spawn(cdpExecPath, cdpArgs, { stdio: "ignore" });
    await waitForCdpReady(cdpUrl);

    // Must reject without explicit user consent
    await assert.rejects(
      () =>
        connectExternalEdgeCdp({
          ownerId,
          cdpUrl,
          userConsent: false,
          blockPrivateNetworks: false,
          appPort: 3000,
        }),
      /consent/i
    );

    // Attach with consent
    const cdpSession = await connectExternalEdgeCdp({
      ownerId,
      cdpUrl,
      userConsent: true,
      blockPrivateNetworks: false,
      appPort: 3000,
    });
    assert.equal(cdpSession.ownership, "external_cdp");
    assert.equal(cdpSession.persistent, true);
    assert.equal(cdpSession.cdpUrl, cdpUrl);
    await cdpSession.pages[0].goto(`${fixture.url}/watch?v=external`, {
      waitUntil: "domcontentloaded",
    });

    // Disconnect via closeBrowserSession -> must NOT kill external browser process!
    const disconnectResult = await closeBrowserSession(cdpSession.id, "closed");
    assert.equal(disconnectResult.closed, true);
    assert.equal(disconnectResult.disconnectedOnly, true);
    assert.equal(externalProc.exitCode, null, "External browser process must stay alive after disconnect");
    const stillAliveBrowser = await waitForCdpReady(cdpUrl, 5_000);
    assert(stillAliveBrowser.length > 0, "External browser CDP endpoint must still respond after disconnect");
    console.log("EXTERNAL_CDP_NON_DESTRUCTIVE_DISCONNECT_OK");
  } finally {
    if (externalProc && externalProc.exitCode === null) {
      externalProc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          externalProc?.kill("SIGKILL");
          resolve();
        }, 3000);
        externalProc?.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    const leftover = getPersistentSessionForOwner(ownerId);
    if (leftover) {
      await closeBrowserSession(leftover.id, "closed").catch(() => {});
    }
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    restoreEnv(envSnap);
    await removeDirSafely(tempRoot);
  }
}

async function main(): Promise<void> {
  await runUnitConfigAndSafetyTests();
  await runPlaywrightLifecycleTests();
  console.log("PERSISTENT_BROWSER_LIFECYCLE_TESTS_ALL_OK");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
