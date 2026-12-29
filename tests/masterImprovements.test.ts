import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import chromium from "@sparticuz/chromium";
import { waitWhilePaused, type AgentControlSignal } from "../server/agent.ts";
import {
  BrowserLockError,
  closeBrowserSession,
  createBrowserSession,
  focusTaskTab,
  getPersistentSessionForOwner,
  getTaskTabBinding,
  releaseBrowserSession,
} from "../server/browserController.ts";
import { evaluateGoalCompletion } from "../server/completionVerifier.ts";
import {
  EncryptedGoogleTokenStore,
  buildPkcePair,
  consumeAndValidateOAuthState,
  createSystemBrowserOAuthRequest,
  exchangeGoogleOAuthCode,
  isGoogleAuthRejectionText,
  refreshGoogleAccessToken,
  revokeGoogleOAuth,
  sanitizeRequestedScopes,
  validateOAuthRedirectUri,
} from "../server/googleOAuth.ts";
import {
  isMediaPlaybackRequest,
  sanitizeDiagnosticUrl,
  verifyVideoPlayback,
} from "../server/playbackDiagnostics.ts";
import * as store from "../server/store.ts";

function makeTinyWebmBuffer(): Buffer {
  // Minimal valid-header WebM? Instead of relying on container codec availability inside headless Chromium,
  // our HTML fixture exposes deterministic media playback simulation hooks for stalled/error/playing tests.
  return Buffer.alloc(0);
}

async function startPlaybackFixtureServer(): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/api/fail-media") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    if (reqUrl.pathname === "/video-playing") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Playing Video Fixture</title></head><body>
        <video id="v"></video>
        <script>
          const v = document.getElementById("v");
          let t = 12.0;
          Object.defineProperty(v, "currentTime", { get: () => t, set: (n) => { t = n; } });
          Object.defineProperty(v, "duration", { get: () => 139 });
          Object.defineProperty(v, "paused", { get: () => false });
          Object.defineProperty(v, "ended", { get: () => false });
          Object.defineProperty(v, "readyState", { get: () => 4 });
          Object.defineProperty(v, "networkState", { get: () => 2 });
          setInterval(() => { t += 0.25; }, 200);
        </script>
      </body></html>`);
      return;
    }
    if (reqUrl.pathname === "/video-stalled") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Stalled Video Fixture</title></head><body>
        <video id="v"></video>
        <script>
          const v = document.getElementById("v");
          Object.defineProperty(v, "currentTime", { get: () => 46.0 });
          Object.defineProperty(v, "duration", { get: () => 139 });
          Object.defineProperty(v, "paused", { get: () => true });
          Object.defineProperty(v, "ended", { get: () => false });
          Object.defineProperty(v, "readyState", { get: () => 2 });
          Object.defineProperty(v, "networkState", { get: () => 2 });
          v.play = () => Promise.resolve();
        </script>
      </body></html>`);
      return;
    }
    if (reqUrl.pathname === "/video-error") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Error Video Fixture</title></head><body>
        <div class="ytp-error-content-wrap-reason">Something went wrong. Refresh or try again later.</div>
        <video id="v"></video>
        <script>
          fetch("/api/fail-media?sig=SECRET_TOKEN_SHOULD_BE_STRIPPED&expire=999").catch(() => {});
          console.error("Simulated player failure");
          const v = document.getElementById("v");
          Object.defineProperty(v, "currentTime", { get: () => 46.0 });
          Object.defineProperty(v, "duration", { get: () => 139 });
          Object.defineProperty(v, "paused", { get: () => true });
          Object.defineProperty(v, "ended", { get: () => false });
          Object.defineProperty(v, "readyState", { get: () => 0 });
          Object.defineProperty(v, "networkState", { get: () => 3 });
          Object.defineProperty(v, "error", { get: () => ({ code: 4, message: "MEDIA_ERR_SRC_NOT_SUPPORTED" }) });
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Fixture ${reqUrl.pathname}</title></head><body><h1>${reqUrl.pathname}</h1></body></html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return { server, url: `http://127.0.0.1:${addr.port}` };
}

async function testAdditionalInstructionsAndWake(): Promise<void> {
  const ownerId = `master-test-owner-${Date.now()}`;
  store.saveUser({
    id: ownerId,
    email: `${ownerId}@example.local`,
    display_name: "Master Test User",
    password_hash: "not-a-real-hash",
    password_salt: "not-a-real-salt",
    email_verified: true,
    firebase_uid: null,
    created_at: store.utcNowIso(),
    updated_at: store.utcNowIso(),
  });
  const taskId = `master-task-${Date.now()}`;
  store.createTask({
    id: taskId,
    ownerId,
    instruction: "Play Sunflower trailer on YouTube",
    targetUrl: "https://www.youtube.com/watch?v=demo",
  });

  // 1. Multiple instructions persist in FIFO order with status progression
  const i1 = store.appendAdditionalInstruction(taskId, ownerId, "Turn on subtitles", {
    status: "received",
    statusNote: "Queued first",
  });
  const i2 = store.appendAdditionalInstruction(taskId, ownerId, "Pause after 10 seconds", {
    status: "received",
    statusNote: "Queued second",
  });
  assert(i1 && i2);
  assert.equal(i1.item.status, "received");

  // Owner isolation check
  assert.equal(store.appendAdditionalInstruction(taskId, "wrong-owner", "Injected"), null);

  // Status progression roundtrip survives DB re-read
  store.updateAdditionalInstructionStatus(taskId, ownerId, i1.item.id, "resuming", "Waking agent");
  store.updateAdditionalInstructionStatus(taskId, ownerId, i1.item.id, "processing", "Re-planning");
  store.updateAdditionalInstructionStatus(taskId, ownerId, i1.item.id, "executing", "Acting on page");
  store.updateAdditionalInstructionStatus(taskId, ownerId, i1.item.id, "applied", "Done");
  const reloaded = store.getTask(taskId);
  assert(reloaded);
  assert.equal((reloaded.additional_instructions || []).length, 2);
  assert.equal(reloaded.additional_instructions![0].text, "Turn on subtitles");
  assert.equal(reloaded.additional_instructions![0].status, "applied");
  assert.ok(reloaded.additional_instructions![0].processed_at);
  assert.equal(reloaded.additional_instructions![1].text, "Pause after 10 seconds");
  assert.equal(reloaded.additional_instructions![1].status, "received");

  // 2. Genuine wake from waitWhilePaused() when instructionWakePending=true
  const control: AgentControlSignal = {
    cancelled: false,
    paused: true,
    manualTakeover: false,
    awaitingDecision: false,
    instructionWakePending: false,
    resumeWaiters: [],
  };
  let woke = false;
  const waiter = waitWhilePaused(control).then(() => {
    woke = true;
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(woke, false, "Agent must stay paused before wake signal");
  control.instructionWakePending = true;
  control.paused = false;
  for (const w of control.resumeWaiters.splice(0)) w();
  await waiter;
  assert.equal(woke, true, "Agent must genuinely wake when instructionWakePending is set");

  // 3. Linked continuation task keeps original attempt untouched
  const contId = `master-task-cont-${Date.now()}`;
  const cont = store.createTask({
    id: contId,
    ownerId,
    instruction: reloaded.instruction,
    parentTaskId: taskId,
    attemptNumber: 2,
    attemptHistory: [
      {
        attempt_number: 1,
        task_id: taskId,
        status: "completed",
        instruction_summary: reloaded.instruction,
        started_at: reloaded.created_at,
        completed_at: new Date().toISOString(),
        step_count: 1,
        verification_summary: "Finished attempt 1",
      },
    ],
    additionalInstructions: reloaded.additional_instructions,
  });
  assert.equal(cont.parent_task_id, taskId);
  assert.equal(cont.attempt_number, 2);
  assert.equal(cont.attempt_history?.length, 1);
  assert.equal((cont.additional_instructions || []).length, 2);

  console.log("MASTER_ADDITIONAL_INSTRUCTIONS_AND_WAKE_OK");
}

async function testGoogleOAuthAndNoSpoofing(): Promise<void> {
  // 1. Verify navigator.webdriver spoofing has been removed from browserController.ts
  const controllerSrc = fs.readFileSync(path.resolve("server", "browserController.ts"), "utf8");
  assert.equal(
    /Object\.defineProperty\(\s*navigator\s*,\s*["']webdriver["']/.test(controllerSrc),
    false,
    "browserController.ts must NOT spoof navigator.webdriver"
  );

  // 2. PKCE S256 & scope/redirect validation
  const pkce = buildPkcePair();
  assert.equal(pkce.method, "S256");
  const expectedChallenge = crypto
    .createHash("sha256")
    .update(pkce.codeVerifier, "ascii")
    .digest("base64url");
  assert.equal(pkce.codeChallenge, expectedChallenge);

  assert.equal(validateOAuthRedirectUri("http://127.0.0.1:3000/api/google-oauth/callback"), true);
  assert.equal(validateOAuthRedirectUri("http://localhost:3000/api/google-oauth/callback/"), true);
  assert.equal(validateOAuthRedirectUri("https://evil.example.com/api/google-oauth/callback"), false);
  assert.equal(validateOAuthRedirectUri("http://127.0.0.1:3000/other"), false);

  const filteredScopes = sanitizeRequestedScopes([
    "openid",
    "email",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://evil.example.com/admin",
  ]);
  assert.deepEqual(filteredScopes, [
    "openid",
    "email",
    "profile",
    "https://www.googleapis.com/auth/gmail.readonly",
  ]);

  assert.equal(
    isGoogleAuthRejectionText("Couldn't sign you in — This browser or app may not be secure."),
    true
  );

  // 3. Local-mode OAuth request, single-use state validation, encrypted store, refresh, revoke
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zop-oauth-test-"));
  const prevEnv = {
    mode: process.env.ZOP_EXECUTION_MODE,
    cid: process.env.GOOGLE_OAUTH_CLIENT_ID,
    csec: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    key: process.env.ZOP_OAUTH_ENCRYPTION_KEY,
  };
  try {
    process.env.ZOP_EXECUTION_MODE = "local";
    process.env.GOOGLE_OAUTH_CLIENT_ID = "demo-client-id.apps.googleusercontent.com";
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "demo-secret-not-real";
    process.env.ZOP_OAUTH_ENCRYPTION_KEY = "unit-test-encryption-key-for-aes-256-gcm";

    const req = createSystemBrowserOAuthRequest({
      ownerId: "user-oauth-1",
      scopes: ["openid", "email", "https://www.googleapis.com/auth/youtube.readonly"],
    });
    assert.match(req.authorizationUrl, /code_challenge_method=S256/);
    assert.throws(() => consumeAndValidateOAuthState("bad-state"), /Invalid|expired|state/i);

    const tokenStore = new EncryptedGoogleTokenStore({ dir: tmpDir });
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({
            access_token: "ya29.PLAINTEXT_SECRET_ACCESS_TOKEN_123",
            refresh_token: "1//PLAINTEXT_REFRESH_TOKEN_456",
            expires_in: 3600,
            scope: "openid email https://www.googleapis.com/auth/youtube.readonly",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("userinfo")) {
        return new Response(JSON.stringify({ email: "user@example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("", { status: 200 });
    };

    const exchanged = await exchangeGoogleOAuthCode({
      code: "auth-code-xyz",
      state: req.state,
      fetchImpl: mockFetch,
      tokenStore,
    });
    assert.equal(exchanged.status.connected, true);
    assert.equal(exchanged.status.email, "user@example.com");

    // Replay of consumed state must fail
    await assert.rejects(
      () =>
        exchangeGoogleOAuthCode({
          code: "auth-code-xyz",
          state: req.state,
          fetchImpl: mockFetch,
          tokenStore,
        }),
      /Invalid|expired|state/i
    );

    // Token file on disk must be encrypted (no plaintext tokens)
    const files = fs.readdirSync(tmpDir);
    assert.equal(files.length, 1);
    const rawOnDisk = fs.readFileSync(path.join(tmpDir, files[0]), "utf8");
    assert.equal(rawOnDisk.includes("PLAINTEXT_SECRET_ACCESS_TOKEN_123"), false);
    assert.equal(rawOnDisk.includes("PLAINTEXT_REFRESH_TOKEN_456"), false);

    // Refresh works
    const refreshed = await refreshGoogleAccessToken("user-oauth-1", {
      fetchImpl: mockFetch,
      tokenStore,
    });
    assert.equal(refreshed.accessToken, "ya29.PLAINTEXT_SECRET_ACCESS_TOKEN_123");

    // Revoke deletes encrypted file
    await revokeGoogleOAuth("user-oauth-1", { fetchImpl: mockFetch, tokenStore });
    assert.equal(tokenStore.load("user-oauth-1"), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevEnv.mode === undefined) delete process.env.ZOP_EXECUTION_MODE;
    else process.env.ZOP_EXECUTION_MODE = prevEnv.mode;
    if (prevEnv.cid === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    else process.env.GOOGLE_OAUTH_CLIENT_ID = prevEnv.cid;
    if (prevEnv.csec === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    else process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevEnv.csec;
    if (prevEnv.key === undefined) delete process.env.ZOP_OAUTH_ENCRYPTION_KEY;
    else process.env.ZOP_OAUTH_ENCRYPTION_KEY = prevEnv.key;
  }

  console.log("MASTER_GOOGLE_OAUTH_AND_NO_SPOOF_OK");
}

async function testTaskToTabMappingAndPlaybackVerification(): Promise<void> {
  const execPath = await chromium.executablePath();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zop-master-tabs-"));
  const ownerId = `master-tabs-owner-${Date.now()}`;
  const fixture = await startPlaybackFixtureServer();

  const prev = {
    mode: process.env.ZOP_EXECUTION_MODE,
    rt: process.env.ZOP_BROWSER_RUNTIME,
    hl: process.env.ZOP_BROWSER_HEADLESS,
    pb: process.env.ZOP_PERSISTENT_BROWSER,
    ud: process.env.ZOP_BROWSER_USER_DATA_DIR,
    ep: process.env.ZOP_BROWSER_EXECUTABLE_PATH,
  };

  try {
    process.env.ZOP_EXECUTION_MODE = "local";
    process.env.ZOP_BROWSER_RUNTIME = "local_chromium";
    process.env.ZOP_BROWSER_HEADLESS = "true";
    process.env.ZOP_PERSISTENT_BROWSER = "true";
    process.env.ZOP_BROWSER_USER_DATA_DIR = path.join(tempRoot, "profile");
    process.env.ZOP_BROWSER_EXECUTABLE_PATH = execPath;

    // Task A opens a tab and navigates to playing video
    const sA = await createBrowserSession({
      ownerId,
      taskId: "tab-task-A",
      blockPrivateNetworks: false,
      appPort: 3000,
    });
    const bA = getTaskTabBinding(sA.id, "tab-task-A");
    assert(bA && bA.page_id);
    const pageA = sA.pageById.get(bA.page_id)!;
    await pageA.goto(`${fixture.url}/video-playing`, { waitUntil: "domcontentloaded" });

    // Playback verification PASSES on advancing video
    const pdOk = await verifyVideoPlayback(pageA, {
      taskId: "tab-task-A",
      observationWindowMs: 1400,
      pollIntervalMs: 350,
      minAdvanceSeconds: 0.4,
    });
    assert.equal(pdOk.verified, true, `Expected advancing video to verify, got: ${pdOk.summary}`);
    assert.equal(pdOk.status, "verified");
    assert.ok(pdOk.advance_seconds >= 0.4);

    // Goal verifier PASSES when playback verified
    assert.equal(isMediaPlaybackRequest("Play Sunflower song on YouTube", pageA.url()), true);
    const gatePass = evaluateGoalCompletion({
      taskId: "tab-task-A",
      instruction: "Play Sunflower song on YouTube",
      researchMode: "general",
      reportRequested: false,
      requestedFields: [],
      hadRealBrowserSession: true,
      finalObservation: {
        url: pageA.url(),
        title: "Playing Video Fixture",
        visibleText: "Playing",
        authChallengeDetected: null,
        accessBlockedReason: null,
      },
      visitedUrls: [pageA.url()],
      recordedSteps: [
        {
          id: "s1",
          task_id: "tab-task-A",
          step_index: 1,
          action_type: "readonly",
          tool_name: "navigate",
          description: "Opened video",
          status: "done",
          created_at: new Date().toISOString(),
        },
      ],
      extractedRecords: [],
      reports: [],
      taskDownloads: [],
      browserDownloads: [],
      interventionHistory: [],
      playbackDiagnostics: pdOk,
    });
    assert.equal(gatePass.final_decision, "completed");

    // Task B concurrent on separate tab SUCCEEDS while Task A stays locked on tab A
    const sB = await createBrowserSession({
      ownerId,
      taskId: "tab-task-B",
      blockPrivateNetworks: false,
      appPort: 3000,
      allowConcurrentTabs: true,
    });
    const bB = getTaskTabBinding(sB.id, "tab-task-B");
    assert(bB && bB.page_id !== bA.page_id);
    const pageB = sB.pageById.get(bB.page_id)!;
    await pageB.goto(`${fixture.url}/video-stalled`, { waitUntil: "domcontentloaded" });

    // Task C trying to steal Task A's locked tab MUST fail with BrowserLockError
    await assert.rejects(
      () =>
        createBrowserSession({
          ownerId,
          taskId: "tab-task-C",
          blockPrivateNetworks: false,
          appPort: 3000,
          reuseTaskTab: true,
          preferredPageId: bA.page_id,
          allowConcurrentTabs: true,
        }),
      (err: unknown) => err instanceof BrowserLockError
    );

    // Playback verification FAILS honestly on stalled video
    const pdStalled = await verifyVideoPlayback(pageB, {
      taskId: "tab-task-B",
      observationWindowMs: 1000,
      pollIntervalMs: 300,
      maxRecoveryAttempts: 1,
    });
    assert.equal(pdStalled.verified, false);
    assert.equal(pdStalled.status, "needs_user_action");

    // Goal verifier REJECTS completed when playback failed verification
    const gateFail = evaluateGoalCompletion({
      taskId: "tab-task-B",
      instruction: "Play Sunflower song on YouTube",
      researchMode: "general",
      reportRequested: false,
      requestedFields: [],
      hadRealBrowserSession: true,
      finalObservation: {
        url: pageB.url(),
        title: "Stalled Video Fixture",
        visibleText: "Paused",
        authChallengeDetected: null,
        accessBlockedReason: null,
      },
      visitedUrls: [pageB.url()],
      recordedSteps: [
        {
          id: "s2",
          task_id: "tab-task-B",
          step_index: 1,
          action_type: "readonly",
          tool_name: "navigate",
          description: "Opened video",
          status: "done",
          created_at: new Date().toISOString(),
        },
      ],
      extractedRecords: [],
      reports: [],
      taskDownloads: [],
      browserDownloads: [],
      interventionHistory: [],
      playbackDiagnostics: pdStalled,
    });
    assert.notEqual(gateFail.final_decision, "completed");
    assert.equal(gateFail.final_decision, "needs_user_action");

    // Playback error overlay captures failed request with query string STRIPPED
    await pageB.goto(`${fixture.url}/video-error`, { waitUntil: "domcontentloaded" });
    await pageB.waitForTimeout(200);
    const pdErr = await verifyVideoPlayback(pageB, {
      taskId: "tab-task-B",
      observationWindowMs: 900,
      pollIntervalMs: 300,
      maxRecoveryAttempts: 1,
    });
    assert.equal(pdErr.verified, false);
    assert.ok(
      pdErr.status === "error" || pdErr.status === "needs_user_action",
      `Expected error or needs_user_action, got ${pdErr.status}`
    );
    assert.match(pdErr.summary, /Something went wrong/i);
    assert.equal(
      sanitizeDiagnosticUrl("https://rr1.googlevideo.com/videoplayback?sig=TOP_SECRET&expire=999"),
      "https://rr1.googlevideo.com/videoplayback"
    );
    const leakedSecret = JSON.stringify(pdErr.failed_requests).includes("SECRET_TOKEN_SHOULD_BE_STRIPPED");
    assert.equal(leakedSecret, false, "Failed media request URLs must strip query strings/tokens");

    // Focusing Task A's tab succeeds and leaves both tabs open after release
    const focused = await focusTaskTab(ownerId, "tab-task-A");
    assert(focused && focused.binding.page_id === bA.page_id);

    await releaseBrowserSession(sA.id, "tab-task-A");
    await releaseBrowserSession(sB.id, "tab-task-B");
    assert.equal(pageA.isClosed(), false, "Tab A must remain open after task completion");
    assert.equal(pageB.isClosed(), false, "Tab B must remain open after task completion");

    // Reopening Task A after its tab is manually closed recovers cleanly with recovered_from_closed_tab=true
    await pageA.close();
    const sARecovered = await createBrowserSession({
      ownerId,
      taskId: "tab-task-A",
      blockPrivateNetworks: false,
      appPort: 3000,
      reuseTaskTab: true,
      preferredPageId: bA.page_id,
    });
    const bARecovered = getTaskTabBinding(sARecovered.id, "tab-task-A");
    assert(bARecovered);
    assert.equal(bARecovered.recovered_from_closed_tab, true);
    assert.notEqual(bARecovered.page_id, bA.page_id);
    await releaseBrowserSession(sARecovered.id, "tab-task-A");
  } finally {
    const leftover = getPersistentSessionForOwner(ownerId);
    if (leftover) await closeBrowserSession(leftover.id, "closed").catch(() => {});
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
    if (prev.mode === undefined) delete process.env.ZOP_EXECUTION_MODE;
    else process.env.ZOP_EXECUTION_MODE = prev.mode;
    if (prev.rt === undefined) delete process.env.ZOP_BROWSER_RUNTIME;
    else process.env.ZOP_BROWSER_RUNTIME = prev.rt;
    if (prev.hl === undefined) delete process.env.ZOP_BROWSER_HEADLESS;
    else process.env.ZOP_BROWSER_HEADLESS = prev.hl;
    if (prev.pb === undefined) delete process.env.ZOP_PERSISTENT_BROWSER;
    else process.env.ZOP_PERSISTENT_BROWSER = prev.pb;
    if (prev.ud === undefined) delete process.env.ZOP_BROWSER_USER_DATA_DIR;
    else process.env.ZOP_BROWSER_USER_DATA_DIR = prev.ud;
    if (prev.ep === undefined) delete process.env.ZOP_BROWSER_EXECUTABLE_PATH;
    else process.env.ZOP_BROWSER_EXECUTABLE_PATH = prev.ep;
  }

  // Silence unused helper warning
  assert.equal(makeTinyWebmBuffer().length, 0);
  console.log("MASTER_TABS_AND_PLAYBACK_OK");
}

async function main(): Promise<void> {
  await testAdditionalInstructionsAndWake();
  await testGoogleOAuthAndNoSpoofing();
  await testTaskToTabMappingAndPlaybackVerification();
  console.log("MASTER_IMPROVEMENTS_TESTS_ALL_OK");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
