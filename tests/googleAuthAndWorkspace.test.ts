import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EncryptedGoogleTokenStore,
  GOOGLE_WORKSPACE_SERVICES_META,
  buildPkcePair,
  consumeAndValidateOAuthState,
  createSystemBrowserOAuthRequest,
  exchangeGoogleOAuthCode,
  getGoogleOAuthStatus,
  hashSessionBinding,
  isEncryptionKeyConfigured,
  redactGoogleSecrets,
  refreshGoogleAccessToken,
  revokeGoogleOAuth,
  sanitizeRequestedScopes,
  validateOAuthRedirectUri,
  verifyGoogleOAuthConnection,
} from "../server/googleOAuth.ts";
import {
  CALENDAR_READONLY_SCOPE,
  DOCS_READONLY_SCOPE,
  DRIVE_READONLY_SCOPE,
  GMAIL_READONLY_SCOPE,
  GoogleApiError,
  SHEETS_READONLY_SCOPE,
  calendarListEvents,
  docsReadDocument,
  driveGetFileMetadata,
  driveReadSupportedFile,
  driveSearchFiles,
  gmailReadMessage,
  gmailSearchMessages,
  sheetsGetSpreadsheetMetadata,
  sheetsReadValues,
} from "../server/googleApiClients.ts";
import {
  classifyGoogleAuthContext,
  detectAccessRestriction,
} from "../server/accessLayer.ts";
import { detectRuntimeObstacle } from "../server/completionVerifier.ts";
import {
  analyzePageTextForAuth,
  hashCookieNames,
  verifyThirdPartyAuthTransition,
} from "../server/thirdPartyAuthVerifier.ts";
import * as store from "../server/store.ts";

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

const origEnv = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in origEnv)) delete process.env[key];
  }
  Object.assign(process.env, origEnv);
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zop-google-auth-test-"));
  const testKey = crypto.randomBytes(32);

  try {
    // 1. Encryption key requirement (NO plaintext .key file fallback)
    await runTest("Token store fails safely when ZOP_OAUTH_ENCRYPTION_KEY is missing", () => {
      delete process.env.ZOP_OAUTH_ENCRYPTION_KEY;
      assert.equal(isEncryptionKeyConfigured(), false);
      const tokenStore = new EncryptedGoogleTokenStore({ dir: path.join(tmpDir, "no-key") });
      assert.throws(
        () =>
          tokenStore.save("user-no-key", {
            accessToken: "ya29.fake-access",
            refreshToken: "1//fake-refresh",
            expiresAtMs: Date.now() + 3600_000,
            scope: "openid email",
            email: "alice@example.com",
            updatedAt: new Date().toISOString(),
          }),
        /ZOP_OAUTH_ENCRYPTION_KEY/
      );
      assert.equal(fs.existsSync(path.join(tmpDir, "no-key", ".key")), false);
      restoreEnv();
    });

    // 2. AES-256-GCM encrypted atomic storage & zero plaintext leakage
    await runTest("EncryptedGoogleTokenStore uses AES-256-GCM atomic writes without plaintext secrets", () => {
      const storeDir = path.join(tmpDir, "enc-store");
      const tokenStore = new EncryptedGoogleTokenStore({ key: testKey, dir: storeDir });
      tokenStore.save("owner-1", {
        accessToken: "ya29.SUPER_SECRET_ACCESS_TOKEN_123",
        refreshToken: "1//SUPER_SECRET_REFRESH_TOKEN_456",
        expiresAtMs: Date.now() + 3600_000,
        scope: `openid email ${GMAIL_READONLY_SCOPE}`,
        email: "alice@example.com",
        updatedAt: new Date().toISOString(),
      });
      const files = fs.readdirSync(storeDir);
      assert.equal(files.length, 1);
      assert.ok(files[0].endsWith(".enc"));
      assert.ok(!files.some((f) => f.includes(".tmp")));
      const raw = fs.readFileSync(path.join(storeDir, files[0]), "utf8");
      assert.ok(!raw.includes("SUPER_SECRET_ACCESS_TOKEN_123"));
      assert.ok(!raw.includes("SUPER_SECRET_REFRESH_TOKEN_456"));
      const loaded = tokenStore.load("owner-1");
      assert.equal(loaded?.accessToken, "ya29.SUPER_SECRET_ACCESS_TOKEN_123");
      assert.equal(loaded?.email, "alice@example.com");

      // Tampering or wrong key fails cleanly
      const wrongKeyStore = new EncryptedGoogleTokenStore({ key: crypto.randomBytes(32), dir: storeDir });
      assert.equal(wrongKeyStore.load("owner-1"), null);
    });

    // 3. PKCE S256, redirect URI validation, and scope allowlist
    await runTest("PKCE S256 pair, loopback redirect validation, and scope allowlist work strictly", () => {
      const pkce = buildPkcePair();
      assert.equal(pkce.method, "S256");
      const expected = crypto.createHash("sha256").update(pkce.codeVerifier, "ascii").digest("base64url");
      assert.equal(pkce.codeChallenge, expected);

      assert.equal(validateOAuthRedirectUri("http://127.0.0.1:3000/api/google-oauth/callback"), true);
      assert.equal(validateOAuthRedirectUri("https://evil.example.com/api/google-oauth/callback"), false);
      assert.equal(validateOAuthRedirectUri("http://127.0.0.1:3000/other"), false);

      const sanitized = sanitizeRequestedScopes([
        GMAIL_READONLY_SCOPE,
        "https://www.googleapis.com/auth/mail.send", // not allowed by default
        "invalid-scope",
      ]);
      assert.ok(sanitized.includes(GMAIL_READONLY_SCOPE));
      assert.ok(!sanitized.includes("https://www.googleapis.com/auth/mail.send"));
      assert.ok(!sanitized.includes("invalid-scope"));
    });

    // 4. OAuth state single-use, session binding, replay prevention, missing encryption key check
    await runTest("createSystemBrowserOAuthRequest enforces encryption key, session binding, and replay protection", () => {
      process.env.ZOP_EXECUTION_MODE = "local";
      process.env.GOOGLE_OAUTH_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
      delete process.env.ZOP_OAUTH_ENCRYPTION_KEY;
      assert.throws(
        () => createSystemBrowserOAuthRequest({ ownerId: "u1", scopes: [GMAIL_READONLY_SCOPE] }),
        /ZOP_OAUTH_ENCRYPTION_KEY/
      );

      process.env.ZOP_OAUTH_ENCRYPTION_KEY = "strong-test-secret-for-unit-tests";
      const bindingHash = hashSessionBinding("bearer-session-alpha");
      const req = createSystemBrowserOAuthRequest({
        ownerId: "u1",
        scopes: [GMAIL_READONLY_SCOPE, DRIVE_READONLY_SCOPE],
        sessionBindingHash: bindingHash,
      });
      const authUrl = new URL(req.authorizationUrl);
      assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
      assert.equal(authUrl.searchParams.get("state"), req.state);

      // Mismatched session binding is rejected
      assert.throws(
        () =>
          consumeAndValidateOAuthState(req.state, {
            expectedOwnerId: "u1",
            expectedSessionBindingHash: hashSessionBinding("different-session"),
          }),
        /session binding mismatch/i
      );

      // Replay attempt after consumption is rejected
      assert.throws(() => consumeAndValidateOAuthState(req.state), /Invalid or already-used/i);

      // Valid consume with matching owner + binding succeeds once
      const req2 = createSystemBrowserOAuthRequest({
        ownerId: "u2",
        scopes: [CALENDAR_READONLY_SCOPE],
        sessionBindingHash: hashSessionBinding("sess-2"),
      });
      const rec = consumeAndValidateOAuthState(req2.state, {
        expectedOwnerId: "u2",
        expectedSessionBindingHash: hashSessionBinding("sess-2"),
      });
      assert.equal(rec.ownerId, "u2");
      assert.throws(() => consumeAndValidateOAuthState(req2.state), /Invalid or already-used/i);
      restoreEnv();
    });

    // 5. Full exchange -> verify -> refresh -> revoke flow (mocked fetchImpl)
    await runTest("OAuth code exchange, live verification states, refresh, and revoke succeed without leaking tokens", async () => {
      process.env.ZOP_EXECUTION_MODE = "local";
      process.env.GOOGLE_OAUTH_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
      process.env.ZOP_OAUTH_ENCRYPTION_KEY = "strong-test-secret-for-unit-tests";
      const tokenStore = new EncryptedGoogleTokenStore({ key: testKey, dir: path.join(tmpDir, "flow") });
      const oauthReq = createSystemBrowserOAuthRequest({
        ownerId: "user-flow",
        scopes: [GMAIL_READONLY_SCOPE, DRIVE_READONLY_SCOPE],
      });
      const mockFetch = async (input: URL | RequestInfo) => {
        const u = String(input);
        if (u.includes("oauth2.googleapis.com/token")) {
          return new Response(
            JSON.stringify({
              access_token: "ya29.mock-access-token",
              refresh_token: "1//mock-refresh-token",
              expires_in: 3600,
              scope: `openid email ${GMAIL_READONLY_SCOPE} ${DRIVE_READONLY_SCOPE}`,
            }),
            { status: 200 }
          );
        }
        if (u.includes("userinfo")) {
          return new Response(JSON.stringify({ email: "operator@example.com" }), { status: 200 });
        }
        if (u.includes("revoke")) {
          return new Response("", { status: 200 });
        }
        throw new Error(`Unexpected fetch URL: ${u}`);
      };

      const exchange = await exchangeGoogleOAuthCode({
        code: "fake-auth-code",
        state: oauthReq.state,
        fetchImpl: mockFetch as typeof fetch,
        tokenStore,
      });
      assert.equal(exchange.status.connected, true);
      assert.equal(exchange.status.email, "operator@example.com");
      assert.equal(exchange.status.services.find((s) => s.id === "gmail")?.connected, true);
      assert.equal(exchange.status.services.find((s) => s.id === "sheets")?.connected, false);
      // Verify public status NEVER exposes tokens
      const statusJson = JSON.stringify(exchange.status);
      assert.ok(!statusJson.includes("ya29.mock-access-token"));
      assert.ok(!statusJson.includes("1//mock-refresh-token"));

      const verified = await verifyGoogleOAuthConnection("user-flow", {
        requiredScopes: [GMAIL_READONLY_SCOPE],
        fetchImpl: mockFetch as typeof fetch,
        tokenStore,
      });
      assert.equal(verified.state, "connected");

      const missingScope = await verifyGoogleOAuthConnection("user-flow", {
        requiredScopes: [SHEETS_READONLY_SCOPE],
        fetchImpl: mockFetch as typeof fetch,
        tokenStore,
      });
      assert.equal(missingScope.state, "insufficient_permissions");
      assert.ok(missingScope.missingScopes.includes(SHEETS_READONLY_SCOPE));

      // Revoked 401 check
      const revokedRes = await verifyGoogleOAuthConnection("user-flow", {
        fetchImpl: (async () => new Response("Unauthorized", { status: 401 })) as typeof fetch,
        tokenStore,
      });
      assert.equal(revokedRes.state, "revoked");

      // Refresh
      const refreshed = await refreshGoogleAccessToken("user-flow", {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ access_token: "ya29.refreshed", expires_in: 3600 }),
            { status: 200 }
          )) as typeof fetch,
        tokenStore,
      });
      assert.equal(refreshed.accessToken, "ya29.refreshed");

      // Revoke deletes local file
      await revokeGoogleOAuth("user-flow", { fetchImpl: mockFetch as typeof fetch, tokenStore });
      assert.equal(getGoogleOAuthStatus("user-flow", tokenStore).connected, false);
      assert.equal(GOOGLE_WORKSPACE_SERVICES_META.length, 5);
      restoreEnv();
    });

    // 6. Secret redaction helper
    await runTest("redactGoogleSecrets removes tokens, secrets, Bearer headers, and auth codes", () => {
      const leaked =
        "Failed Bearer ya29.abc_DEF-123 with refresh 1//0gXYZ_secret client GOCSPX-mySecret https://cb?code=4/0AUTH&access_token=tok123";
      const safe = redactGoogleSecrets(leaked);
      assert.ok(!safe.includes("ya29.abc_DEF-123"));
      assert.ok(!safe.includes("1//0gXYZ_secret"));
      assert.ok(!safe.includes("GOCSPX-mySecret"));
      assert.ok(!safe.includes("4/0AUTH"));
      assert.ok(!safe.includes("tok123"));
    });

    // 7. Google Workspace API clients (Gmail, Drive, Docs, Sheets, Calendar) + error classification
    await runTest("Google Workspace API clients fetch structured Gmail, Drive, Docs, Sheets, Calendar data cleanly", async () => {
      const apiStore = new EncryptedGoogleTokenStore({ key: testKey, dir: path.join(tmpDir, "apis") });
      apiStore.save("api-user", {
        accessToken: "ya29.api-secret-token",
        refreshToken: "1//api-refresh",
        expiresAtMs: Date.now() + 3600_000,
        scope: [
          "openid",
          "email",
          GMAIL_READONLY_SCOPE,
          DRIVE_READONLY_SCOPE,
          DOCS_READONLY_SCOPE,
          SHEETS_READONLY_SCOPE,
          CALENDAR_READONLY_SCOPE,
        ].join(" "),
        email: "dev@example.com",
        updatedAt: new Date().toISOString(),
      });

      const bodyB64 = Buffer.from("Hello from Gmail API test body!", "utf8").toString("base64url");
      const mockFetch = (async (input: URL | RequestInfo) => {
        const u = String(input);
        if (u.includes("gmail.googleapis.com/gmail/v1/users/me/messages?maxResults")) {
          return new Response(JSON.stringify({ messages: [{ id: "msg1", threadId: "th1" }] }), { status: 200 });
        }
        if (u.includes("gmail.googleapis.com/gmail/v1/users/me/messages/msg1")) {
          return new Response(
            JSON.stringify({
              id: "msg1",
              threadId: "th1",
              snippet: "Hello snippet",
              labelIds: ["INBOX"],
              payload: {
                headers: [
                  { name: "Subject", value: "Weekly Update" },
                  { name: "From", value: "team@example.com" },
                  { name: "Date", value: "Mon, 29 Dec 2026 10:00:00 +0000" },
                ],
                parts: [{ mimeType: "text/plain", body: { data: bodyB64 } }],
              },
            }),
            { status: 200 }
          );
        }
        if (u.includes("drive/v3/files?")) {
          return new Response(
            JSON.stringify({
              files: [
                {
                  id: "doc1",
                  name: "Project Plan",
                  mimeType: "application/vnd.google-apps.document",
                  modifiedTime: "2026-12-29T00:00:00Z",
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (u.includes("drive/v3/files/doc1/export")) {
          return new Response("Exported Doc Text", { status: 200 });
        }
        if (u.includes("drive/v3/files/doc1?")) {
          return new Response(
            JSON.stringify({
              id: "doc1",
              name: "Project Plan",
              mimeType: "application/vnd.google-apps.document",
            }),
            { status: 200 }
          );
        }
        if (u.includes("docs.googleapis.com/v1/documents/doc1")) {
          return new Response(
            JSON.stringify({
              documentId: "doc1",
              title: "Architecture Notes",
              body: {
                content: [
                  { paragraph: { elements: [{ textRun: { content: "Line 1\n" } }] } },
                  { paragraph: { elements: [{ textRun: { content: "Line 2\n" } }] } },
                ],
              },
            }),
            { status: 200 }
          );
        }
        if (u.includes("sheets.googleapis.com/v4/spreadsheets/sh1/values")) {
          return new Response(
            JSON.stringify({
              range: "Summary!A1:B2",
              values: [
                ["Metric", "Value"],
                ["Tasks", "42"],
              ],
            }),
            { status: 200 }
          );
        }
        if (u.includes("sheets.googleapis.com/v4/spreadsheets/sh1?")) {
          return new Response(
            JSON.stringify({
              spreadsheetId: "sh1",
              properties: { title: "KPI Tracker" },
              sheets: [{ properties: { sheetId: 0, title: "Summary", gridProperties: { rowCount: 100, columnCount: 10 } } }],
            }),
            { status: 200 }
          );
        }
        if (u.includes("calendar/v3/calendars/primary/events")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: "ev1",
                  summary: "Design Review",
                  start: { dateTime: "2026-12-30T15:00:00Z" },
                  end: { dateTime: "2026-12-30T16:00:00Z" },
                  location: "Meet",
                  attendees: [{}, {}],
                },
              ],
            }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected API call: ${u}`);
      }) as typeof fetch;

      const mailSearch = await gmailSearchMessages({ ownerId: "api-user", query: "Weekly" }, { fetchImpl: mockFetch, tokenStore: apiStore });
      assert.equal(mailSearch.count, 1);
      assert.equal(mailSearch.messages[0].subject, "Weekly Update");

      const mailDetail = await gmailReadMessage({ ownerId: "api-user", messageId: "msg1" }, { fetchImpl: mockFetch, tokenStore: apiStore });
      assert.ok(mailDetail.bodyText.includes("Hello from Gmail API test body!"));

      const driveList = await driveSearchFiles({ ownerId: "api-user", query: "Project" }, { fetchImpl: mockFetch, tokenStore: apiStore });
      assert.equal(driveList.files[0].name, "Project Plan");

      const driveMeta = await driveGetFileMetadata({ ownerId: "api-user", fileId: "doc1" }, { fetchImpl: mockFetch, tokenStore: apiStore });
      assert.equal(driveMeta.id, "doc1");

      const driveFile = await driveReadSupportedFile({ ownerId: "api-user", fileId: "doc1" }, { fetchImpl: mockFetch, tokenStore: apiStore });
      assert.equal(driveFile.content, "Exported Doc Text");

      const doc = await docsReadDocument({ ownerId: "api-user", documentId: "doc1" }, { fetchImpl: mockFetch, tokenStore: apiStore });
      assert.equal(doc.title, "Architecture Notes");
      assert.ok(doc.content.includes("Line 1") && doc.content.includes("Line 2"));

      const sheetMeta = await sheetsGetSpreadsheetMetadata({ ownerId: "api-user", spreadsheetId: "sh1" }, { fetchImpl: mockFetch, tokenStore: apiStore });
      assert.equal(sheetMeta.sheets[0].title, "Summary");

      const sheetValues = await sheetsReadValues({ ownerId: "api-user", spreadsheetId: "sh1" }, { fetchImpl: mockFetch, tokenStore: apiStore });
      assert.deepEqual(sheetValues.headers, ["Metric", "Value"]);
      assert.equal(sheetValues.rows[1][1], "42");

      const events = await calendarListEvents({ ownerId: "api-user", query: "Design" }, { fetchImpl: mockFetch, tokenStore: apiStore });
      assert.equal(events.events[0].summary, "Design Review");
      assert.equal(events.events[0].attendeesCount, 2);

      // 403 error classification without token leakage
      await assert.rejects(
        () =>
          gmailSearchMessages(
            { ownerId: "api-user", query: "x" },
            {
              fetchImpl: (async () =>
                new Response(
                  JSON.stringify({ error: { message: "Scope denied ya29.api-secret-token" } }),
                  { status: 403 }
                )) as typeof fetch,
              tokenStore: apiStore,
            }
          ),
        (err: unknown) =>
          err instanceof GoogleApiError &&
          err.code === "insufficient_permissions" &&
          !err.message.includes("ya29.api-secret-token")
      );
    });

    // 8. Third-party Google SSO vs Google Workspace classification
    await runTest("accessLayer and completionVerifier separate third-party Google SSO from Workspace OAuth", () => {
      const ssoCtx = classifyGoogleAuthContext({
        url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=https://app.notion.so/callback",
        previousUrl: "https://app.notion.so/login",
      });
      assert.equal(ssoCtx.authContext, "third_party_google_sso");
      assert.equal(ssoCtx.originatingHost, "app.notion.so");

      const wsCtx = classifyGoogleAuthContext({
        url: "https://accounts.google.com/ServiceLogin?service=mail",
        previousUrl: "https://mail.google.com/mail",
      });
      assert.equal(wsCtx.authContext, "workspace_oauth");

      const restriction = detectAccessRestriction({
        url: "https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn",
        previousUrl: "https://linear.app/login",
        visibleText: "Sign in to continue to linear.app",
      });
      assert.equal(restriction.authContext, "third_party_google_sso");
      assert.equal(restriction.recommendedAction, "third_party_google_sso");
      assert.match(restriction.message, /does NOT authenticate third-party/i);

      const obsResult = detectRuntimeObstacle({
        observation: {
          url: "https://accounts.google.com/v3/signin/identifier",
          title: "Sign in - Google Accounts",
          visibleText: "Sign in to continue to linear.app",
        } as Parameters<typeof detectRuntimeObstacle>[0]["observation"],
        previousUrl: "https://linear.app/login",
      });
      assert.equal(obsResult.kind, "third_party_google_sso");

      // CAPTCHA and MFA remain strictly preserved
      const captchaObs = detectRuntimeObstacle({
        observation: {
          url: "https://example.com/check",
          title: "Verify you are human",
          visibleText: "Please solve the reCAPTCHA puzzle",
          authChallengeDetected: "CAPTCHA detected",
        } as Parameters<typeof detectRuntimeObstacle>[0]["observation"],
      });
      assert.equal(captchaObs.kind, "captcha");
    });

    // 9. Third-party auth-state verification (no false completion!)
    await runTest("verifyThirdPartyAuthTransition distinguishes authenticated, still_blocked, needs_user_action, and partial", () => {
      const before = {
        url: "https://accounts.google.com/o/oauth2/v2/auth",
        cookieCount: 1,
        cookieNamesHash: hashCookieNames(["g_state"]),
        hasLoginPrompt: true,
      };

      const stillOnGoogle = verifyThirdPartyAuthTransition({
        before,
        originatingHost: "example.app",
        after: {
          url: "https://accounts.google.com/signin/v2",
          hostname: "accounts.google.com",
          pathname: "/signin/v2",
          title: "Sign in",
          cookieCount: 1,
          cookieNamesHash: before.cookieNamesHash,
          ...analyzePageTextForAuth({ url: "https://accounts.google.com/signin/v2", visibleText: "Enter your email" }),
          capturedAt: new Date().toISOString(),
        },
      });
      assert.equal(stillOnGoogle.status, "still_blocked");
      assert.equal(stillOnGoogle.verified, false);

      const onboarding = verifyThirdPartyAuthTransition({
        before,
        originatingHost: "example.app",
        after: {
          url: "https://example.app/welcome",
          hostname: "example.app",
          pathname: "/welcome",
          title: "Complete your profile",
          cookieCount: 2,
          cookieNamesHash: hashCookieNames(["g_state", "session"]),
          ...analyzePageTextForAuth({ url: "https://example.app/welcome", visibleText: "Accept terms and complete your profile" }),
          capturedAt: new Date().toISOString(),
        },
      });
      assert.equal(onboarding.status, "needs_user_action");
      assert.equal(onboarding.verified, false);

      const uncertain = verifyThirdPartyAuthTransition({
        before,
        originatingHost: "example.app",
        after: {
          url: "https://example.app/home",
          hostname: "example.app",
          pathname: "/home",
          title: "Example App",
          cookieCount: 1,
          cookieNamesHash: before.cookieNamesHash,
          ...analyzePageTextForAuth({ url: "https://example.app/home", visibleText: "Welcome to our homepage features overview" }),
          capturedAt: new Date().toISOString(),
        },
      });
      assert.equal(uncertain.status, "partial");
      assert.equal(uncertain.verified, false);

      const authenticated = verifyThirdPartyAuthTransition({
        before,
        originatingHost: "example.app",
        after: {
          url: "https://example.app/dashboard",
          hostname: "example.app",
          pathname: "/dashboard",
          title: "Dashboard",
          cookieCount: 3,
          cookieNamesHash: hashCookieNames(["g_state", "sid", "csrf"]),
          ...analyzePageTextForAuth({ url: "https://example.app/dashboard", visibleText: "Dashboard · Account settings · Sign out" }),
          capturedAt: new Date().toISOString(),
        },
      });
      assert.equal(authenticated.status, "authenticated");
      assert.equal(authenticated.verified, true);
    });

    // 10. SQLite persistence of TaskRecord.auth_handoff
    await runTest("TaskRecord.auth_handoff persists cleanly in SQLite store", () => {
      const ownerId = `test-owner-${crypto.randomUUID()}`;
      const nowIso = store.utcNowIso();
      store.saveUser({
        id: ownerId,
        email: `${ownerId}@example.com`,
        display_name: "Auth Handoff Test User",
        password_hash: "not-a-real-hash",
        password_salt: "not-a-real-salt",
        email_verified: true,
        firebase_uid: null,
        created_at: nowIso,
        updated_at: nowIso,
      });
      const id = `test-handoff-${crypto.randomUUID()}`;
      store.createTask({
        id,
        ownerId,
        instruction: "Log in to demo site",
        explicitTargetUrl: "https://example.app",
      });
      const updated = store.updateTask(
        id,
        {
          auth_handoff: {
            kind: "third_party_google_sso",
            status: "partial",
            originating_url: "https://example.app/login",
            originating_host: "example.app",
            auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
            service_id: null,
            service_name: "example.app",
            step_index: 2,
            approval_id: null,
            pre_takeover_url: "https://accounts.google.com/o/oauth2/v2/auth",
            pre_takeover_cookie_count: 1,
            verification_evidence: ["Left accounts.google.com"],
            reason: "Needs visual confirmation.",
            started_at: store.utcNowIso(),
            updated_at: store.utcNowIso(),
          },
        },
        true
      );
      const reloaded = store.getTask(id);
      assert.equal(updated.auth_handoff?.kind, "third_party_google_sso");
      assert.equal(reloaded?.auth_handoff?.status, "partial");
      assert.equal(reloaded?.auth_handoff?.originating_host, "example.app");
      assert.equal(reloaded?.auth_handoff?.step_index, 2);
      store.deleteTaskForOwner(id, ownerId);
    });
  } finally {
    restoreEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
