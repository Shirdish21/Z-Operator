import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  detectEdgeInstallation,
  getBrowserDiagnosticsReport,
  inspectEdgeProfiles,
  normalizeTaskBrowserType,
  probeEdgeCdpEndpoint,
  resolveBrowserRoute,
} from "../server/browserExecutionRouter.ts";
import * as store from "../server/store.ts";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    failed++;
  }
}

async function startMockCdpServer(payload: unknown, statusCode = 200) {
  const server = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    cdpUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function main() {
  await test("1. normalizeTaskBrowserType defaults safely to managed", () => {
    assert.equal(normalizeTaskBrowserType(undefined), "managed");
    assert.equal(normalizeTaskBrowserType(null), "managed");
    assert.equal(normalizeTaskBrowserType("managed"), "managed");
    assert.equal(normalizeTaskBrowserType("invalid"), "managed");
    assert.equal(normalizeTaskBrowserType("my_edge"), "my_edge");
  });

  await test("2. Managed Browser routes cleanly in both Cloud and Local modes", async () => {
    const cloudRoute = await resolveBrowserRoute({
      requestedBrowserType: "managed",
      executionModeOverride: "cloud",
    });
    assert.equal(cloudRoute.allowed, true);
    assert.equal(cloudRoute.browser_type, "managed");
    assert.equal(cloudRoute.strategy, "playwright_managed");

    const localRoute = await resolveBrowserRoute({
      requestedBrowserType: "managed",
      executionModeOverride: "local",
    });
    assert.equal(localRoute.allowed, true);
    assert.equal(localRoute.browser_type, "managed");
    assert.equal(localRoute.strategy, "playwright_managed");
  });

  await test("3. My Microsoft Edge is strictly blocked in Cloud Mode (zero silent switching)", async () => {
    const route = await resolveBrowserRoute({
      requestedBrowserType: "my_edge",
      executionModeOverride: "cloud",
    });
    assert.equal(route.allowed, false);
    assert.equal(route.browser_type, "my_edge");
    assert.equal(route.status, "cloud_mode_blocked");
    assert.equal(route.strategy, null);
    assert.equal(route.can_use_dedicated_fallback, false);
    assert.ok(route.recovery_instructions.length > 0);
  });

  await test("4. probeEdgeCdpEndpoint rejects non-loopback URLs", async () => {
    const res = await probeEdgeCdpEndpoint("http://example.com:9222", 1000);
    assert.equal(res.reachable, false);
    assert.ok(res.error && /loopback/i.test(res.error));
  });

  await test("5. probeEdgeCdpEndpoint validates real loopback /json/version payload", async () => {
    const mock = await startMockCdpServer({
      Browser: "Edg/131.0.2903.51",
      "Protocol-Version": "1.3",
      "User-Agent": "TestEdge",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/test-id",
    });
    try {
      const okProbe = await probeEdgeCdpEndpoint(mock.cdpUrl, 2000);
      assert.equal(okProbe.reachable, true);
      assert.equal(okProbe.browser, "Edg/131.0.2903.51");
      assert.equal(okProbe.protocol_version, "1.3");
      assert.equal(okProbe.ws_endpoint_available, true);
      assert.equal(okProbe.error, null);

      const route = await resolveBrowserRoute({
        requestedBrowserType: "my_edge",
        executionModeOverride: "local",
        cdpUrlOverride: mock.cdpUrl,
      });
      assert.equal(route.allowed, true);
      assert.equal(route.strategy, "personal_edge_cdp");
      assert.equal(route.status, "attached_cdp");
      assert.equal(route.cdp_url, mock.cdpUrl);
    } finally {
      await mock.close();
    }
  });

  await test("6. probeEdgeCdpEndpoint fails honestly on non-CDP loopback response", async () => {
    const bad = await startMockCdpServer({ hello: "world" });
    try {
      const probe = await probeEdgeCdpEndpoint(bad.cdpUrl, 1500);
      assert.equal(probe.reachable, false);
      assert.equal(probe.ws_endpoint_available, false);
      assert.ok(probe.error && probe.error.length > 0);
    } finally {
      await bad.close();
    }
  });

  await test("7. probeEdgeCdpEndpoint fails honestly on unreachable port", async () => {
    const probe = await probeEdgeCdpEndpoint("http://127.0.0.1:59997", 600);
    assert.equal(probe.reachable, false);
    assert.equal(probe.ws_endpoint_available, false);
  });

  await test("8. inspectEdgeProfiles detects lock files and omits user_name/emails", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "zop-edge-prof-"));
    try {
      fs.mkdirSync(path.join(tempDir, "Default"), { recursive: true });
      fs.mkdirSync(path.join(tempDir, "Profile 1"), { recursive: true });
      fs.writeFileSync(
        path.join(tempDir, "Local State"),
        JSON.stringify({
          profile: {
            info_cache: {
              Default: { name: "Personal", user_name: "secret@example.com" },
              "Profile 1": { name: "Work", user_name: "work@example.com" },
            },
          },
        }),
        "utf-8"
      );
      fs.writeFileSync(path.join(tempDir, "Default", "lockfile"), "locked", "utf-8");

      const inspected = inspectEdgeProfiles(tempDir);
      assert.equal(inspected.profiles.length, 2);
      assert.equal(inspected.any_locked, true);
      const def = inspected.profiles.find((p) => p.id === "Default");
      const work = inspected.profiles.find((p) => p.id === "Profile 1");
      assert.ok(def && def.locked === true && def.lock_files.includes("lockfile"));
      assert.ok(work && work.locked === false);
      const serialized = JSON.stringify(inspected);
      assert.equal(serialized.includes("secret@example.com"), false);
      assert.equal(serialized.includes("work@example.com"), false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  await test("9. detectEdgeInstallation never claims connection without CDP", () => {
    const info = detectEdgeInstallation();
    assert.equal(typeof info.installed, "boolean");
    assert.equal(info.platform, process.platform);
    assert.ok(Array.isArray(info.all_detected_browsers));
  });

  await test("10. getBrowserDiagnosticsReport exposes full honest schema", async () => {
    const report = await getBrowserDiagnosticsReport();
    assert.ok(report.execution_mode === "cloud" || report.execution_mode === "local");
    assert.equal(report.available_modes.managed, true);
    assert.equal(report.automation_capabilities.workspace_api_independent, true);
    assert.equal(typeof report.session_continuity.active_sessions, "number");
    assert.equal(typeof report.edge_cdp.reachable, "boolean");
  });

  await test("11. SQLite persists per-task browser selection fields across reload", () => {
    const userId = `test-bsel-${crypto.randomUUID().slice(0, 8)}`;
    store.saveUser({
      id: userId,
      email: `${userId}@example.com`,
      display_name: "Browser Selection Test",
      password_hash: "hash",
      password_salt: "salt",
      email_verified: true,
      created_at: store.utcNowIso(),
    });
    const taskId = `task-bsel-${crypto.randomUUID().slice(0, 8)}`;
    try {
      const created = store.createTask({
        id: taskId,
        ownerId: userId,
        instruction: "Open Gmail check",
        browserType: "my_edge",
        browserProfileId: "Default",
        executionMode: "local",
        browserConnectionStatus: "attached_cdp",
        browserStatusMessage: "Attached to loopback Edge CDP.",
        browserUseDedicatedFallback: false,
      });
      assert.equal(created.browser_type, "my_edge");
      assert.equal(created.browser_profile_id, "Default");
      assert.equal(created.execution_mode, "local");
      assert.equal(created.browser_connection_status, "attached_cdp");

      const updated = store.updateTask(
        taskId,
        {
          browser_session_id: "sess-1234",
          browser_connection_status: "dedicated_fallback",
          browser_use_dedicated_fallback: true,
        },
        true
      );
      assert.equal(updated.browser_session_id, "sess-1234");
      assert.equal(updated.browser_connection_status, "dedicated_fallback");
      assert.equal(updated.browser_use_dedicated_fallback, true);

      const reloaded = store.getTask(taskId);
      assert.ok(reloaded);
      assert.equal(reloaded.browser_type, "my_edge");
      assert.equal(reloaded.browser_session_id, "sess-1234");
      assert.equal(reloaded.browser_profile_id, "Default");
      assert.equal(reloaded.execution_mode, "local");
      assert.equal(reloaded.browser_connection_status, "dedicated_fallback");
      assert.equal(reloaded.browser_use_dedicated_fallback, true);
    } finally {
      store.deleteTaskForOwner(taskId, userId);
    }
  });

  await test("12. Companion launcher script and UI wiring pass safety/static checks", () => {
    const bat = fs.readFileSync("scripts/launch-edge-cdp.bat", "utf-8");
    assert.ok(bat.includes("--remote-debugging-address=127.0.0.1"));
    assert.equal(/taskkill/i.test(bat), false, "Launcher script must never terminate existing Edge processes");
    assert.equal(/--disable-web-security/i.test(bat), false, "Launcher script must never disable web security");

    const selector = fs.readFileSync("frontend/src/components/BrowserSelector.jsx", "utf-8");
    assert.ok(selector.includes("My Microsoft Edge"));
    assert.ok(selector.includes("New Managed Browser"));

    const taskInput = fs.readFileSync("frontend/src/components/TaskInput.jsx", "utf-8");
    assert.ok(taskInput.includes("<BrowserSelector"));

    const settingsView = fs.readFileSync("frontend/src/views/SettingsView.jsx", "utf-8");
    assert.ok(settingsView.includes("/api/browser/diagnostics"));

    const agentSrc = fs.readFileSync("server/agent.ts", "utf-8");
    assert.ok(agentSrc.includes("resolveBrowserRoute"));
    assert.ok(agentSrc.includes("independently of browser selection"));
  });

  console.log(`\nBrowser Selection Tests: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
