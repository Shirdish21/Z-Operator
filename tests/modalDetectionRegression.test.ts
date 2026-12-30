import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import {
  clickElement,
  closeBrowserSession,
  createBrowserSession,
  dismissBlockingOverlay,
  DomRefMismatchError,
  fillElement,
  getActivePageForSession,
  observePage,
  pressKeyWithOutcome,
} from "../server/browserController.ts";
import { detectRuntimeObstacle } from "../server/completionVerifier.ts";
import {
  applyEnv,
  createTempProfileDir,
  logTestBrowserDiagnostics,
  removeDirSafely,
  resolveTestBrowserConfig,
  restoreEnv,
  snapshotEnv,
} from "./testBrowserConfig.ts";

function startFixtureServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const routes: Record<string, string> = {
    // 1–4. Amazon-style search results page with sticky filter sidebar, class*="overlay" wrappers,
    // skip link, Popular Shopping Ideas, Eligible for Free Delivery, product cards, and autocomplete widget
    "/s": `<!DOCTYPE html>
      <html>
      <head>
        <title>Amazon.in : Sony PlayStation 5 console</title>
        <style>
          body { margin: 0; font-family: sans-serif; height: 2000px; }
          header { background: #131921; color: #fff; padding: 12px 20px; position: sticky; top: 0; z-index: 20; }
          .nav-overlay-wrapper { position: sticky; top: 0; }
          .layout { display: flex; }
          aside.filter-modal-sidebar {
            width: 260px;
            position: sticky;
            top: 60px;
            height: 600px;
            background: #f7f7f7;
            padding: 16px;
          }
          main { flex: 1; padding: 16px; }
          .s-result-overlay-box { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
          .product-card-overlay { border: 1px solid #ddd; padding: 12px; background: #fff; }
          .search-suggestions-overlay {
            position: absolute;
            top: 52px;
            left: 20px;
            width: 380px;
            background: #fff;
            color: #111;
            border: 1px solid #ccc;
            z-index: 30;
          }
          .plain-role-dialog-promo {
            padding: 10px;
            background: #eef6ff;
            border: 1px solid #99c;
            margin-bottom: 12px;
          }
        </style>
      </head>
      <body>
        <header class="nav-overlay-wrapper">
          <a href="#results" class="skip-link-overlay">Skip to main search results</a>
          <form role="search" action="/s" method="GET">
            <input type="search" name="k" value="Sony PlayStation 5 console" aria-label="Search Amazon.in" />
            <button type="submit">Go</button>
          </form>
          <div role="listbox" class="search-suggestions-overlay" aria-label="Search suggestions">
            <div role="option">sony playstation 5 console slim</div>
            <div role="option">sony playstation 5 digital edition</div>
            <div role="option">ps5 controller bundle</div>
          </div>
        </header>
        <div class="layout">
          <aside class="filter-modal-sidebar">
            <h3>Eligible for Free Delivery</h3>
            <p>Free Shipping. Get FREE Shipping on eligible orders shipped by Amazon.</p>
            <label><input type="checkbox" /> Eligible for Free Delivery</label>
          </aside>
          <main role="main" id="results" class="results-modal-container">
            <div role="dialog" class="plain-role-dialog-promo">
              <strong>Popular Shopping Ideas</strong>: Slim Digital Controller Bundle. See more deals below.
            </div>
            <div class="s-result-overlay-box" data-component-type="s-search-results">
              <article class="product-card-overlay" data-component-type="s-search-result" data-asin="B001">
                <h2>Sony PlayStation 5 Console Slim</h2>
                <p>Eligible for Free Delivery • ₹49,990</p>
                <a href="/dp/B001">See more</a>
              </article>
              <article class="product-card-overlay" data-component-type="s-search-result" data-asin="B002">
                <h2>Sony PlayStation 5 Digital Edition</h2>
                <p>Free Shipping on eligible orders • ₹44,990</p>
                <a href="/dp/B002">See more</a>
              </article>
              <article class="product-card-overlay" data-component-type="s-search-result" data-asin="B003">
                <h2>Slim Digital Controller Bundle</h2>
                <p>Get FREE Shipping on eligible orders shipped by Amazon • ₹54,490</p>
                <a href="/dp/B003">See more</a>
              </article>
            </div>
          </main>
        </div>
      </body>
      </html>`,

    // 5. Genuine blocking modal dialog (role="dialog" aria-modal="true" + backdrop)
    "/genuine-dialog": `<!DOCTYPE html>
      <html>
      <head><title>Genuine Modal Dialog</title></head>
      <body style="margin:0; height:1200px;">
        <main style="padding:40px;">
          <h1>Store Page</h1>
          <input type="search" aria-label="Search store" placeholder="Search..." />
          <button type="button">Browse Catalog</button>
        </main>
        <div class="modal-backdrop" style="position:fixed; inset:0; background:rgba(0,0,0,0.6); z-index:999;"></div>
        <div role="dialog" aria-modal="true" style="position:fixed; top:25%; left:30%; width:40%; padding:24px; background:#fff; z-index:1000; border-radius:8px;">
          <h2>Choose your delivery location</h2>
          <p>Please select your pincode or region before continuing to shop.</p>
          <button type="button">Dismiss</button>
        </div>
      </body>
      </html>`,

    // 6. Genuine alertdialog blocking interaction
    "/genuine-alertdialog": `<!DOCTYPE html>
      <html>
      <head><title>Alert Dialog</title></head>
      <body style="margin:0; height:1200px;">
        <main style="padding:40px;">
          <h1>Account Settings</h1>
          <button type="button">Save Changes</button>
        </main>
        <div role="alertdialog" aria-modal="true" style="position:fixed; inset:20% 28%; background:#fff; border:2px solid #c00; padding:24px; z-index:1200;">
          <h2>Session Expiring</h2>
          <p>Your session is about to expire. Confirm to keep working or cancel to sign out.</p>
          <button type="button">Stay Signed In</button>
        </div>
      </body>
      </html>`,

    // 7. Visible fixed overlay (no ARIA role) blocking viewport center & interactive controls
    "/blocking-overlay": `<!DOCTYPE html>
      <html>
      <head><title>Overlay Blocker</title></head>
      <body style="margin:0; height:1200px;">
        <main style="padding:60px;">
          <h1>Main Article Content</h1>
          <button type="button" style="position:fixed; top:50%; left:50%; width:120px; height:40px;">Read Now</button>
        </main>
        <div class="app-overlay-gate" style="position:fixed; inset:0; background:rgba(0,0,0,0.72); z-index:5000; display:flex; align-items:center; justify-content:center; color:#fff;">
          <div style="background:#222; padding:30px; border-radius:8px;">
            <h2>Action Required Before Continuing</h2>
            <p>Confirm your regional storefront preferences to unlock this page.</p>
          </div>
        </div>
      </body>
      </html>`,

    // 8. Non-blocking promotional banner & sticky header & bottom toast
    "/non-blocking-banner": `<!DOCTYPE html>
      <html>
      <head><title>Promo Banners</title></head>
      <body style="margin:0; height:1600px;">
        <header style="position:sticky; top:0; background:#111; color:#fff; padding:14px;">
          <a href="/">Home</a> <a href="/deals">Deals</a>
        </header>
        <div class="promo-overlay-banner" style="position:fixed; top:60px; left:0; right:0; height:40px; background:#fef3c7; z-index:50; padding:8px 16px;">
          Get FREE Shipping on eligible orders over $35! Limited time festive offer.
        </div>
        <main style="padding:120px 40px;">
          <h1>Featured Products</h1>
          <p>Normal shopping page with an unobstructed center and clickable buttons.</p>
          <input type="search" aria-label="Search products" />
          <button type="button">Search</button>
        </main>
        <div class="toast-modal-notice" style="position:fixed; bottom:16px; right:16px; width:260px; background:#fff; border:1px solid #ddd; padding:12px; z-index:50;">
          Someone just purchased this item!
        </div>
      </body>
      </html>`,

    // 9. Hidden dialogs (display:none, visibility:hidden, opacity:0, aria-hidden="true", closed <dialog>)
    "/hidden-dialogs": `<!DOCTYPE html>
      <html>
      <head><title>Hidden Dialogs</title></head>
      <body style="margin:0; height:1000px;">
        <main style="padding:40px;">
          <h1>Clean Page</h1>
          <button type="button">Continue</button>
        </main>
        <div role="dialog" aria-modal="true" style="display:none; position:fixed; inset:0; z-index:999;">Hidden display none dialog text</div>
        <div role="dialog" aria-modal="true" style="visibility:hidden; position:fixed; inset:0; z-index:999;">Hidden visibility dialog text</div>
        <div role="dialog" aria-modal="true" style="opacity:0; position:fixed; inset:0; z-index:999;">Zero opacity dialog text</div>
        <div role="dialog" aria-modal="true" aria-hidden="true" style="position:fixed; inset:0; z-index:999;">Aria hidden dialog text</div>
        <dialog style="position:fixed; inset:20%;">Closed native dialog text here</dialog>
      </body>
      </html>`,

    // 10. Pointer-events:none overlay & detached dialog (removed before observe)
    "/non-blocking-pe-none": `<!DOCTYPE html>
      <html>
      <head><title>Pointer Events None</title></head>
      <body style="margin:0; height:1000px;">
        <main style="padding:40px;">
          <h1>Interactive Page</h1>
          <button id="go-btn" type="button">Click Me</button>
        </main>
        <div class="loading-overlay" role="dialog" aria-modal="true" style="position:fixed; inset:0; pointer-events:none; background:rgba(0,0,0,0.08); z-index:900;">
          Non-blocking pass-through overlay text
        </div>
      </body>
      </html>`,

    // 11–12. Homepage search form submitting via Go click or Enter -> navigates to /s?k=...
    "/home": `<!DOCTYPE html>
      <html>
      <head><title>Store Home</title></head>
      <body style="margin:0;">
        <header style="padding:20px; background:#131921; color:#fff;">
          <form role="search" id="search-form" action="/s" method="GET">
            <input type="search" id="q" name="k" aria-label="Search store" placeholder="Search products..." />
            <button type="submit" id="go">Go</button>
          </form>
        </header>
        <main style="padding:40px;">
          <h1>Welcome to Storefront</h1>
          <p>Enter a query above to search products.</p>
        </main>
      </body>
      </html>`,

    // 13a. CAPTCHA challenge
    "/captcha": `<!DOCTYPE html>
      <html>
      <head><title>Security Check</title></head>
      <body>
        <main>
          <h1>Enter the characters you see below</h1>
          <p>Please verify you are human to continue. Complete the CAPTCHA challenge.</p>
        </main>
      </body>
      </html>`,

    // 13b. OTP / MFA
    "/otp": `<!DOCTYPE html>
      <html>
      <head><title>Two-Factor Verification</title></head>
      <body>
        <main>
          <h1>Two-factor authentication</h1>
          <p>Enter the 6-digit verification code (OTP) sent to your phone.</p>
          <input type="text" name="otp" aria-label="Verification code" />
        </main>
      </body>
      </html>`,

    // 14. Payment confirmation screen
    "/checkout": `<!DOCTYPE html>
      <html>
      <head><title>Checkout</title></head>
      <body>
        <main>
          <h1>Complete Purchase</h1>
          <label>Card number <input type="text" autocomplete="cc-number" name="cardNumber" /></label>
          <button type="button">Place your order</button>
        </main>
      </body>
      </html>`,

    // Delayed JS navigation after Enter/click submit
    "/delayed-home": `<!DOCTYPE html>
      <html>
      <head><title>Delayed Search Home</title></head>
      <body>
        <form id="delayed-form">
          <input type="search" id="dq" aria-label="Delayed search" />
          <button type="submit" id="dgo">Go</button>
        </form>
        <script>
          document.getElementById("delayed-form").addEventListener("submit", function (e) {
            e.preventDefault();
            var q = encodeURIComponent(document.getElementById("dq").value || "");
            setTimeout(function () {
              window.location.href = "/s?k=" + q;
            }, 350);
          });
        </script>
      </body>
      </html>`,
  };

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const html = routes[reqUrl.pathname] || "<!DOCTYPE html><html><body>Not found</body></html>";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Failed to bind fixture server");
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function run(): Promise<void> {
  const prevEnv = snapshotEnv();
  const tempRoot = createTempProfileDir("zop-modal-test-");
  const profileDir = path.join(tempRoot, "profile");
  const config = await resolveTestBrowserConfig({
    persistentBrowser: false,
    profileDir,
    preferCloudOnLinux: true,
    headlessDefault: true,
  });
  applyEnv(config.envVars);
  logTestBrowserDiagnostics("modalDetectionRegression", config, profileDir);

  const { server, baseUrl } = await startFixtureServer();
  const session = await createBrowserSession({
    taskId: "modal-regression-task",
    ownerId: "modal-regression-owner",
    headless: config.headless,
    blockPrivateNetworks: false,
  });

  try {
    const page = getActivePageForSession(session);
    await page.setViewportSize({ width: 1280, height: 720 });

    // Scenario 1–4: Amazon-style nav, skip link, search suggestions, search results, product cards,
    // sticky sidebar with modal class, shipping/delivery text, plain non-modal role="dialog"
    await page.goto(`${baseUrl}/s?k=Sony+PlayStation+5+console`, { waitUntil: "domcontentloaded" });
    const obsSearch = await observePage(session);
    assert.equal(
      obsSearch.blockingOverlays.length,
      0,
      `Expected 0 false-positive blocking overlays on search results, got: ${JSON.stringify(obsSearch.blockingOverlays)}`
    );
    const searchObstacle = detectRuntimeObstacle({ observation: obsSearch });
    assert.equal(
      searchObstacle.detected,
      false,
      `Expected no runtime obstacle on search results, got: ${searchObstacle.kind} (${searchObstacle.title})`
    );
    const rejectedCount = (obsSearch.overlayDiagnostics || []).filter((d) => !d.accepted).length;
    assert.ok(rejectedCount >= 1, "Expected diagnostic records explaining rejected non-blocking candidates");
    console.log("PASS [1-4]: Amazon-style nav, suggestions, results, product cards, and sticky filter NOT flagged as modal");

    // Scenario 5: Genuine blocking dialog (role="dialog" aria-modal="true" + backdrop)
    await page.goto(`${baseUrl}/genuine-dialog`, { waitUntil: "domcontentloaded" });
    const obsDialog = await observePage(session);
    assert.equal(obsDialog.blockingOverlays.length, 1, "Expected genuine aria-modal dialog to be detected");
    assert.equal(obsDialog.blockingOverlays[0].ariaModal, "true");
    assert.equal(obsDialog.blockingOverlays[0].hasBackdrop, true);
    assert.ok(obsDialog.blockingOverlays[0].confidence! >= 0.9);
    const dialogObstacle = detectRuntimeObstacle({ observation: obsDialog });
    assert.equal(dialogObstacle.detected, true);
    assert.equal(dialogObstacle.kind, "popup_overlay");
    assert.ok(dialogObstacle.diagnostic, "Expected structured diagnostic metadata on popup obstacle");
    const dimRes = await dismissBlockingOverlay(session);
    assert.equal(dimRes.dismissed, true, "Expected dismissBlockingOverlay to click real modal Dismiss button");
    console.log("PASS [5]: Genuine blocking dialog detected with diagnostic evidence & dismiss works");

    // Scenario 6: Genuine alertdialog
    await page.goto(`${baseUrl}/genuine-alertdialog`, { waitUntil: "domcontentloaded" });
    const obsAlert = await observePage(session);
    assert.equal(obsAlert.blockingOverlays.length, 1, "Expected genuine alertdialog to be detected");
    assert.equal(obsAlert.blockingOverlays[0].role, "alertdialog");
    const alertObstacle = detectRuntimeObstacle({ observation: obsAlert });
    assert.equal(alertObstacle.detected, true);
    assert.equal(alertObstacle.kind, "popup_overlay");
    console.log("PASS [6]: Genuine alertdialog detected");

    // Scenario 7: Visible fixed overlay blocking intended action & viewport center (no ARIA role)
    await page.goto(`${baseUrl}/blocking-overlay`, { waitUntil: "domcontentloaded" });
    const obsOverlay = await observePage(session);
    assert.equal(obsOverlay.blockingOverlays.length, 1, "Expected full-viewport blocking overlay to be detected");
    assert.equal(obsOverlay.blockingOverlays[0].blocksCenter, true);
    assert.equal(obsOverlay.blockingOverlays[0].blocksTarget, true);
    assert.ok(obsOverlay.blockingOverlays[0].blocksInteractiveCount! >= 1);
    const ovObstacle = detectRuntimeObstacle({ observation: obsOverlay });
    assert.equal(ovObstacle.detected, true);
    assert.equal(ovObstacle.kind, "popup_overlay");
    console.log("PASS [7]: Visible fixed overlay blocking viewport center/controls detected");

    // Scenario 8: Non-blocking promotional banner, sticky header, and corner toast
    await page.goto(`${baseUrl}/non-blocking-banner`, { waitUntil: "domcontentloaded" });
    const obsPromo = await observePage(session);
    assert.equal(
      obsPromo.blockingOverlays.length,
      0,
      `Expected non-blocking promo banner/header/toast NOT flagged, got: ${JSON.stringify(obsPromo.blockingOverlays)}`
    );
    assert.equal(detectRuntimeObstacle({ observation: obsPromo }).detected, false);
    console.log("PASS [8]: Non-blocking promo banner, sticky header, and corner toast NOT flagged");

    // Scenario 9: Hidden dialogs
    await page.goto(`${baseUrl}/hidden-dialogs`, { waitUntil: "domcontentloaded" });
    const obsHidden = await observePage(session);
    assert.equal(obsHidden.blockingOverlays.length, 0, "Expected hidden/closed dialogs NOT flagged");
    console.log("PASS [9]: Hidden/aria-hidden/opacity:0/closed dialogs NOT flagged");

    // Scenario 10: pointer-events:none overlay & detached element / stale ref rejection
    await page.goto(`${baseUrl}/non-blocking-pe-none`, { waitUntil: "domcontentloaded" });
    const obsPe = await observePage(session);
    assert.equal(obsPe.blockingOverlays.length, 0, "Expected pointer-events:none overlay NOT flagged");
    const btnEl = obsPe.interactiveElements.find((e) => e.text.includes("Click Me"));
    assert.ok(btnEl, "Expected Click Me button in observation");
    // Detach button after observing to simulate stale DOM ref
    await page.evaluate(() => {
      document.getElementById("go-btn")?.remove();
    });
    await assert.rejects(
      () =>
        clickElement(session, {
          ref: btnEl.ref,
          obsId: obsPe.observationId,
          expectedUrl: obsPe.url,
          expected: {
            ref: btnEl.ref,
            obsId: obsPe.observationId,
            expectedUrl: obsPe.url,
            tag: btnEl.tag,
            role: btnEl.role,
            text: btnEl.text,
          },
        }),
      (err: unknown) => err instanceof DomRefMismatchError
    );
    console.log("PASS [10]: pointer-events:none overlay ignored & detached stale target safely rejected");

    // Scenario 11–12: Search submit followed by delayed navigation refreshes observation & reports completed nav
    await page.goto(`${baseUrl}/delayed-home`, { waitUntil: "domcontentloaded" });
    const obsHome = await observePage(session);
    const searchInput = obsHome.interactiveElements.find((e) => e.tag === "input");
    assert.ok(searchInput, "Expected search input on delayed-home");
    await fillElement(session, {
      ref: searchInput.ref,
      value: "Sony PlayStation 5 console",
      obsId: obsHome.observationId,
      expectedUrl: obsHome.url,
    });
    const keyOutcome = await pressKeyWithOutcome(session, "Enter");
    assert.equal(keyOutcome.urlChanged, true, "Expected pressKeyWithOutcome(Enter) to wait for delayed navigation");
    assert.ok(keyOutcome.url.includes("/s?k="), `Expected navigated search URL, got ${keyOutcome.url}`);
    const obsAfterNav = await observePage(session);
    assert.notEqual(obsAfterNav.observationId, obsHome.observationId, "Expected new observationId after search navigation");
    assert.ok(obsAfterNav.url.includes("/s?k="), "Expected refreshed observation URL to match search results");
    assert.equal(obsAfterNav.blockingOverlays.length, 0, "Expected 0 false positives after search navigation");
    console.log("PASS [11-12]: Delayed search submit waits for navigation, refreshes observation, and reports URL change");

    // Also test clicking Go button triggers navigation settle & outcome verification
    await page.goto(`${baseUrl}/home`, { waitUntil: "domcontentloaded" });
    const obsHome2 = await observePage(session);
    const qInput = obsHome2.interactiveElements.find((e) => e.tag === "input");
    const goBtn = obsHome2.interactiveElements.find((e) => e.text === "Go");
    assert.ok(qInput && goBtn);
    await fillElement(session, {
      ref: qInput.ref,
      value: "PS5",
      obsId: obsHome2.observationId,
      expectedUrl: obsHome2.url,
    });
    const clickRes = await clickElement(session, {
      ref: goBtn.ref,
      obsId: obsHome2.observationId,
      expectedUrl: obsHome2.url,
      expected: {
        ref: goBtn.ref,
        obsId: obsHome2.observationId,
        expectedUrl: obsHome2.url,
        tag: goBtn.tag,
        role: goBtn.role,
        text: goBtn.text,
        type: goBtn.type,
      },
    });
    assert.equal(clickRes.outcomeVerified, true);
    assert.ok(clickRes.url.includes("/s?k=PS5"), `Expected Go click to navigate to /s?k=PS5, got ${clickRes.url}`);
    console.log("PASS [12b]: Search Go button click settles cleanly on search results URL");

    // Scenario 13: CAPTCHA and OTP/MFA detection preserved
    await page.goto(`${baseUrl}/captcha`, { waitUntil: "domcontentloaded" });
    const obsCaptcha = await observePage(session);
    const captchaRes = detectRuntimeObstacle({ observation: obsCaptcha });
    assert.equal(captchaRes.detected, true);
    assert.equal(captchaRes.kind, "captcha", `Expected captcha obstacle, got ${captchaRes.kind}`);

    await page.goto(`${baseUrl}/otp`, { waitUntil: "domcontentloaded" });
    const obsOtp = await observePage(session);
    const otpRes = detectRuntimeObstacle({ observation: obsOtp });
    assert.equal(otpRes.detected, true);
    assert.equal(otpRes.kind, "mfa_otp", `Expected mfa_otp obstacle, got ${otpRes.kind}`);
    console.log("PASS [13]: CAPTCHA and OTP/MFA safety detection preserved");

    // Scenario 14: Payment confirmation & approval protection preserved
    await page.goto(`${baseUrl}/checkout`, { waitUntil: "domcontentloaded" });
    const obsPay = await observePage(session);
    assert.ok(obsPay.paymentOrConfirmationDetected, "Expected paymentOrConfirmationDetected to be populated");
    const payRes = detectRuntimeObstacle({ observation: obsPay });
    assert.equal(payRes.detected, true);
    assert.equal(payRes.kind, "payment_confirmation", `Expected payment_confirmation, got ${payRes.kind}`);
    console.log("PASS [14]: Payment confirmation & approval safety detection preserved");

    console.log("ALL MODAL DETECTION REGRESSION TESTS PASSED (14/14 scenarios).");
  } finally {
    await closeBrowserSession(session.id).catch(() => {});
    server.close();
    await removeDirSafely(tempRoot);
    restoreEnv(prevEnv);
  }
}

run().catch((err) => {
  console.error("MODAL DETECTION REGRESSION FAILED:", err);
  process.exit(1);
});
