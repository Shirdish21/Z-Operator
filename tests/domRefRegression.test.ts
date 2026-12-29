import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import {
  clickElement,
  closeBrowserSession,
  createBrowserSession,
  DomRefMismatchError,
  fillElement,
  getDomRefDebugLogs,
  observePage,
} from "../server/browserController.ts";
import {
  selectSafeFallbackCandidate,
  validateResolvedElement,
  type ResolvedElementSnapshot,
} from "../server/domRefValidation.ts";
import {
  applyEnv,
  createTempProfileDir,
  logTestBrowserDiagnostics,
  removeDirSafely,
  resolveTestBrowserConfig,
  restoreEnv,
  snapshotEnv,
} from "./testBrowserConfig.ts";

function makeSnapshot(overrides: Partial<ResolvedElementSnapshot> = {}): ResolvedElementSnapshot {
  return {
    matchCount: 1,
    connected: true,
    visible: true,
    disabled: false,
    inFooter: false,
    obsId: "obs_1_abc",
    ref: "e1",
    tag: "a",
    role: "link",
    type: "",
    label: "",
    text: "Official Product Page",
    href: "https://example.com/product/123",
    name: null,
    placeholder: null,
    id: null,
    dataTestId: null,
    ...overrides,
  };
}

async function runPureValidationTests(): Promise<void> {
  // 1. Valid direct match
  const valid = validateResolvedElement(
    {
      ref: "e1",
      obsId: "obs_1_abc",
      tag: "a",
      role: "link",
      text: "Official Product Page",
      href: "https://example.com/product/123",
    },
    makeSnapshot()
  );
  assert.equal(valid.ok, true, "Expected exact match to pass validation");

  // 2. Duplicate refs in live DOM must fail
  const dup = validateResolvedElement({ ref: "e1" }, makeSnapshot({ matchCount: 2 }));
  assert.equal(dup.ok, false);
  assert.match(dup.reason, /duplicate_ref_in_dom/);

  // 3. Hidden element must fail
  const hidden = validateResolvedElement(
    { ref: "e1" },
    makeSnapshot({ visible: false, hiddenReason: "display_none" })
  );
  assert.equal(hidden.ok, false);
  assert.match(hidden.reason, /hidden_element/);

  // 4. Detached element must fail
  const detached = validateResolvedElement({ ref: "e1" }, makeSnapshot({ connected: false }));
  assert.equal(detached.ok, false);
  assert.match(detached.reason, /detached_element/);

  // 5. Footer "More" mismatch must fail
  const footerMore = validateResolvedElement(
    {
      ref: "e5",
      obsId: "obs_1_abc",
      tag: "a",
      role: "link",
      text: "Sony WH-1000XM5 Headphones",
      href: "https://shop.example.com/sony-xm5",
    },
    makeSnapshot({
      ref: "e5",
      text: "More",
      href: "https://www.google.com/intl/en/about",
      inFooter: true,
    })
  );
  assert.equal(footerMore.ok, false);
  assert.match(footerMore.reason, /unexpected_footer_element/);

  // 6. Stale observation ID must fail
  const staleObs = validateResolvedElement(
    { ref: "e1", obsId: "obs_1_abc" },
    makeSnapshot({ obsId: "obs_2_def" })
  );
  assert.equal(staleObs.ok, false);
  assert.match(staleObs.reason, /stale_observation_id/);

  // 7. Wrong text / href even with same obsId & tag must fail
  const wrongTarget = validateResolvedElement(
    {
      ref: "e1",
      obsId: "obs_1_abc",
      tag: "a",
      role: "link",
      text: "Checkout Now",
      href: "https://shop.example.com/checkout",
    },
    makeSnapshot({ text: "More", href: "https://shop.example.com/footer-more" })
  );
  assert.equal(wrongTarget.ok, false);
  assert.match(wrongTarget.reason, /target_mismatch/);

  // 8. Safe fallback ignores footer & matches moved link by href
  const fb = selectSafeFallbackCandidate(
    {
      ref: "e3",
      tag: "a",
      role: "link",
      text: "Sony WH-1000XM5",
      href: "https://shop.example.com/sony-xm5",
    },
    [
      {
        ref: "e1",
        tag: "a",
        role: "link",
        label: "",
        text: "More",
        href: "https://www.google.com/more",
        inFooter: true,
      },
      {
        ref: "e9",
        tag: "a",
        role: "link",
        label: "",
        text: "Sony WH-1000XM5 Wireless",
        href: "https://shop.example.com/sony-xm5",
        inFooter: false,
      },
    ]
  );
  assert.ok(fb && !fb.ambiguous);
  assert.equal(fb.candidate.ref, "e9");
  assert.equal(fb.method, "fallback_href");

  // 9. Ambiguous fallback refuses to guess between two different links with identical text
  const ambig = selectSafeFallbackCandidate(
    { ref: "e3", tag: "a", role: "link", text: "View details" },
    [
      {
        ref: "e4",
        tag: "a",
        role: "link",
        label: "",
        text: "View details",
        href: "https://shop.example.com/item-a",
      },
      {
        ref: "e5",
        tag: "a",
        role: "link",
        label: "",
        text: "View details",
        href: "https://shop.example.com/item-b",
      },
    ]
  );
  assert.ok(ambig?.ambiguous, "Expected identical text with different hrefs to be marked ambiguous");

  console.log("UNIT_VALIDATION_TESTS_OK");
}

function startFixtureServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = req.url || "/";
      res.setHeader("Content-Type", "text/html; charset=utf-8");

      if (url === "/product/alpha") {
        res.end(`<!doctype html><html><head><title>Alpha Product</title></head><body><main><h1>Alpha Product Page</h1><p>Verified destination reached.</p></main></body></html>`);
        return;
      }
      if (url === "/wrong/footer-more") {
        res.end(`<!doctype html><html><head><title>Wrong Footer More</title></head><body><main><h1>ERROR: Footer More Clicked!</h1></main></body></html>`);
        return;
      }

      res.end(`<!doctype html>
<html>
<head>
  <title>Search Results Fixture</title>
  <style>
    .sr-only { position: absolute; width: 1px; height: 1px; clip: rect(0, 0, 0, 0); overflow: hidden; }
    .hidden-disp { display: none; }
    .hidden-vis { visibility: hidden; }
    .hidden-op { opacity: 0; }
    .no-pe { pointer-events: none; }
    footer, #fbar { margin-top: 80px; padding: 12px; border-top: 1px solid #ccc; }
    button, a { display: inline-block; padding: 8px 12px; margin: 4px; }
  </style>
</head>
<body>
  <main>
    <h1>Search Results</h1>
    <input id="q" name="q" aria-label="Search query" placeholder="Search..." value="alpha" data-zop-ref="e1" />
    <button id="noopBtn" type="button">No-Op Button</button>
    <button id="toggleBtn" type="button" aria-expanded="false">Toggle Details</button>
    <div id="details" class="hidden-disp">Expanded dynamic details section with extra info for verification.</div>

    <div id="results">
      <a id="targetAlpha" href="/product/alpha" data-zop-ref="e1">Alpha Official Product</a>
      <a id="otherBeta" href="/product/beta">Beta Unrelated Result</a>
    </div>

    <!-- Hidden / non-interactive decoys (must be excluded from observation!) -->
    <a id="decoyDisp" class="hidden-disp" href="/wrong/disp">Hidden Display Link</a>
    <a id="decoyVis" class="hidden-vis" href="/wrong/vis">Hidden Visibility Link</a>
    <a id="decoyOp" class="hidden-op" href="/wrong/op">Hidden Opacity Link</a>
    <a id="decoyAria" aria-hidden="true" href="/wrong/aria">Aria Hidden Link</a>
    <a id="decoyHiddenAttr" hidden href="/wrong/attr">Hidden Attr Link</a>
    <a id="decoySr" class="sr-only" href="/wrong/sr">SR Only Clipped Link</a>
    <a id="decoyPe" class="no-pe" href="/wrong/pe">Pointer Events None Link</a>
    <input type="hidden" name="csrf" value="secret" />
  </main>

  <footer id="fbar" role="contentinfo">
    <a id="footerMore" href="/wrong/footer-more" data-zop-ref="e1">More</a>
    <a id="footerPrivacy" href="/wrong/privacy">Privacy</a>
  </footer>

  <script>
    window.__footerMoreClicked = false;
    window.__alphaClicked = false;
    document.getElementById("footerMore").addEventListener("click", function (e) {
      window.__footerMoreClicked = true;
    });
    document.getElementById("targetAlpha").addEventListener("click", function () {
      window.__alphaClicked = true;
    });
    document.getElementById("toggleBtn").addEventListener("click", function () {
      var btn = document.getElementById("toggleBtn");
      var expanded = btn.getAttribute("aria-expanded") === "true";
      btn.setAttribute("aria-expanded", String(!expanded));
      document.getElementById("details").className = expanded ? "hidden-disp" : "";
    });
  </script>
</body>
</html>`);
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Failed to bind fixture server");
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function runPlaywrightRegressionTests(): Promise<void> {
  const tempRoot = createTempProfileDir("zop-dom-ref-");
  const profileDir = path.join(tempRoot, "profile");
  const envSnap = snapshotEnv();
  const browserConfig = await resolveTestBrowserConfig({
    persistentBrowser: false,
    profileDir,
    preferCloudOnLinux: true,
  });
  applyEnv(browserConfig.envVars);
  logTestBrowserDiagnostics("domRefRegression", browserConfig, profileDir);

  const { server, baseUrl } = await startFixtureServer();
  let session: Awaited<ReturnType<typeof createBrowserSession>> | null = null;

  try {
    const activeSession = await createBrowserSession({
      ownerId: "regression-test",
      taskId: "dom-ref-regression",
      blockPrivateNetworks: false,
    });
    session = activeSession;
    const page = activeSession.pages[0];
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });

    // Test 1: Pre-existing duplicate data-zop-ref attributes wiped; unique refs generated; hidden & footer excluded
    const obs1 = await observePage(session);
    assert.ok(obs1.observationId, "Expected observationId to be set");
    const refs = obs1.interactiveElements.map((e) => e.ref);
    assert.equal(new Set(refs).size, refs.length, "All observed interactive refs must be unique");

    const domRefCountInfo = await page.evaluate(() => {
      const counts: Record<string, number> = {};
      for (const el of document.querySelectorAll("[data-zop-ref]")) {
        const r = el.getAttribute("data-zop-ref") || "";
        counts[r] = (counts[r] || 0) + 1;
      }
      const duplicates = Object.entries(counts).filter(([, c]) => c > 1);
      return { total: Object.keys(counts).length, duplicates };
    });
    assert.equal(domRefCountInfo.duplicates.length, 0, "DOM must contain zero duplicate data-zop-ref values");

    const allTexts = obs1.interactiveElements.map((e) => e.text).join(" | ");
    for (const forbidden of [
      "Hidden Display Link",
      "Hidden Visibility Link",
      "Hidden Opacity Link",
      "Aria Hidden Link",
      "Hidden Attr Link",
      "SR Only Clipped Link",
      "Pointer Events None Link",
      "More",
      "Privacy",
    ]) {
      assert.equal(
        allTexts.includes(forbidden),
        false,
        `Forbidden hidden/footer element leaked into interactiveElements: ${forbidden}`
      );
    }
    assert.ok((obs1.footerElementsFiltered || 0) >= 2, "Expected footer elements to be counted as filtered");
    assert.equal(
      obs1.paginationHints.some((p) => /more/i.test(p.text)),
      false,
      "Footer 'More' link must never appear in paginationHints"
    );

    const alphaEl = obs1.interactiveElements.find((e) => e.text === "Alpha Official Product");
    const searchInput = obs1.interactiveElements.find((e) => e.name === "q");
    const noopBtn = obs1.interactiveElements.find((e) => e.text === "No-Op Button");
    const toggleBtn = obs1.interactiveElements.find((e) => e.text === "Toggle Details");
    assert.ok(alphaEl && searchInput && noopBtn && toggleBtn, "Expected visible fixture elements to be observed");

    // Test 2: Clicking a no-op button returns outcomeVerified: false; clicking toggle returns outcomeVerified: true
    const noopRes = await clickElement(session, { ref: noopBtn.ref });
    assert.equal(noopRes.outcomeVerified, false, "No-op button click must report outcomeVerified=false");

    const toggleRes = await clickElement(session, { ref: toggleBtn.ref });
    assert.equal(toggleRes.outcomeVerified, true, "Toggle button click must report outcomeVerified=true");
    assert.ok(
      toggleRes.outcomeSignals.some((s) => s === "element_state_changed" || s === "dom_content_changed"),
      `Expected state or DOM mutation signal, got: ${toggleRes.outcomeSignals.join(", ")}`
    );

    // Test 3: Target mismatch (ref hijacked to footer 'More' button) NEVER clicks footer 'More' and safely recovers!
    const obsBeforeHijack = await observePage(session);
    const freshAlpha = obsBeforeHijack.interactiveElements.find((e) => e.text === "Alpha Official Product")!;
    assert.ok(freshAlpha);

    // Simulate DOM mutation + stale ref collision where footer 'More' steals alpha's ref and is placed earlier in DOM
    await page.evaluate((stolenRef) => {
      const target = document.getElementById("targetAlpha")!;
      target.removeAttribute("data-zop-ref");
      target.removeAttribute("data-zop-obs");

      // Insert a hijacked decoy before targetAlpha with the stolen ref
      const hijacked = document.createElement("a");
      hijacked.id = "hijackedMore";
      hijacked.textContent = "More";
      hijacked.href = "/wrong/footer-more";
      hijacked.setAttribute("data-zop-ref", stolenRef);
      hijacked.setAttribute("data-zop-obs", "obs_stale_999");
      const results = document.getElementById("results")!;
      results.insertBefore(hijacked, target);
    }, freshAlpha.ref);

    // Because expected points to Alpha Official Product, browserController MUST NOT click hijackedMore;
    // it refreshes DOM, finds targetAlpha via safe fallback (href/text), and navigates to /product/alpha!
    const recoveredClick = await clickElement(session, {
      ref: freshAlpha.ref,
      expected: freshAlpha,
    });
    assert.equal(recoveredClick.fallbackUsed, true, "Expected safe fallback to recover stale hijacked ref");
    assert.equal(recoveredClick.outcomeVerified, true, "Expected navigation outcome to be verified");
    assert.ok(
      recoveredClick.url.endsWith("/product/alpha"),
      `Expected navigation to /product/alpha, got ${recoveredClick.url}`
    );

    const logsAfterRecovery = getDomRefDebugLogs(session);
    assert.ok(
      logsAfterRecovery.some((l) => l.phase === "validate" && l.resolutionMethod === "unresolved"),
      "Expected validate failure debug log entry"
    );
    assert.ok(
      logsAfterRecovery.some((l) => l.phase === "fallback" && l.fallbackUsed),
      "Expected fallback recovery debug log entry"
    );

    // Test 4: Duplicate data-zop-ref injected into live DOM triggers duplicate rejection + safe recovery
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    const obsDup = await observePage(session);
    const alphaDup = obsDup.interactiveElements.find((e) => e.text === "Alpha Official Product")!;
    await page.evaluate((r) => {
      document.getElementById("footerMore")!.setAttribute("data-zop-ref", r);
    }, alphaDup.ref);

    const dupRecovered = await clickElement(session, { ref: alphaDup.ref, expected: alphaDup });
    assert.equal(dupRecovered.fallbackUsed, true, "Expected duplicate ref to trigger refresh + fallback");
    assert.ok(dupRecovered.url.endsWith("/product/alpha"), "Must click Alpha, never footer More");
    assert.ok(
      getDomRefDebugLogs(session).some((l) => l.reason.includes("duplicate_ref_in_dom")),
      "Expected duplicate_ref_in_dom to be logged"
    );

    // Test 5: Dynamic search result update where target disappears completely -> refuses to click wrong element!
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    const obsGone = await observePage(session);
    const alphaGone = obsGone.interactiveElements.find((e) => e.text === "Alpha Official Product")!;
    await page.evaluate(() => {
      document.getElementById("targetAlpha")!.remove();
    });

    await assert.rejects(
      () => clickElement(activeSession, { ref: alphaGone.ref, expected: alphaGone }),
      (err: unknown) =>
        err instanceof DomRefMismatchError &&
        Boolean(err.refreshedObservation) &&
        err.reason.includes("no_safe_fallback")
    );
    assert.ok(!page.url().includes("/wrong/"), "Must never click unrelated/footer element when target disappears");

    // Test 6: Target hidden before click -> refuses to click hidden element
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    const obsHide = await observePage(session);
    const alphaHide = obsHide.interactiveElements.find((e) => e.text === "Alpha Official Product")!;
    await page.evaluate(() => {
      document.getElementById("targetAlpha")!.style.display = "none";
    });
    await assert.rejects(
      () => clickElement(activeSession, { ref: alphaHide.ref, expected: alphaHide }),
      (err: unknown) => err instanceof DomRefMismatchError
    );
    assert.ok(
      getDomRefDebugLogs(session).some((l) => l.reason.includes("hidden_element")),
      "Expected hidden_element reason in debug logs"
    );

    // Test 7: fillElement recovers stale ref safely when input stays on page after DOM shift
    const obsFill = await observePage(session);
    const qEl = obsFill.interactiveElements.find((e) => e.name === "q")!;
    await page.evaluate((r) => {
      const inp = document.getElementById("q")!;
      inp.setAttribute("data-zop-obs", "obs_old_000");
      const decoy = document.createElement("input");
      decoy.setAttribute("data-zop-ref", r);
      decoy.setAttribute("data-zop-obs", "obs_old_000");
      decoy.setAttribute("aria-label", "Unrelated decoy");
      document.body.prepend(decoy);
    }, qEl.ref);
    const fillRes = await fillElement(session, {
      ref: qEl.ref,
      label: qEl.label,
      value: "updated query",
    });
    assert.equal(fillRes.fallbackUsed, true);
    const realInputVal = await page.inputValue("#q");
    assert.equal(realInputVal, "updated query", "fillElement must populate the real #q input, not decoy");

    console.log("PLAYWRIGHT_DOM_REF_REGRESSION_OK");
  } finally {
    if (session) {
      await closeBrowserSession(session.id, "closed").catch(() => {});
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreEnv(envSnap);
    await removeDirSafely(tempRoot);
  }
}

(async () => {
  await runPureValidationTests();
  await runPlaywrightRegressionTests();
})();
