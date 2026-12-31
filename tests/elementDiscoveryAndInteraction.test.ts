import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import {
  clickElement,
  closeBrowserSession,
  createBrowserSession,
  DomRefMismatchError,
  fillElement,
  hoverElement,
  navigatePage,
  observePage,
  selectOption,
  setCheckbox,
} from "../server/browserController.ts";
import {
  buildRegionChangeSummary,
  classifyBrowserActionError,
  detectNewTabsDiff,
  inferEditableTargetCandidate,
  recommendInteractionStrategy,
  type ElementLikeForIntelligence,
  type ObservedRegion,
} from "../server/elementIntelligence.ts";
import {
  applyEnv,
  createTempProfileDir,
  logTestBrowserDiagnostics,
  removeDirSafely,
  resolveTestBrowserConfig,
  restoreEnv,
  snapshotEnv,
} from "./testBrowserConfig.ts";

function runPureIntelligenceUnitTests(): void {
  // 1. Error classification coverage
  const missingTarget = classifyBrowserActionError(
    new Error("fill requires either 'ref' or 'label'."),
    "fill"
  );
  assert.equal(missingTarget.kind, "missing_target");
  assert.equal(missingTarget.shouldReobserve, true);
  assert.equal(missingTarget.retryable, true);

  const intercepted = classifyBrowserActionError(
    new Error("click_intercepted: Element obscured by <div#promo>"),
    "click"
  );
  assert.equal(intercepted.kind, "click_intercepted");
  assert.match(intercepted.recoveryStrategy, /overlay|obstructing/i);

  const crossOrigin = classifyBrowserActionError(
    new Error("frame_access_denied: Cross-origin frame prevented access"),
    "click"
  );
  assert.equal(crossOrigin.kind, "frame_access_denied");
  assert.equal(crossOrigin.shouldRequestHuman, true);
  assert.equal(crossOrigin.retryable, false);

  const disabledErr = classifyBrowserActionError(
    new Error("disabled_element: Target element is disabled"),
    "click"
  );
  assert.equal(disabledErr.kind, "element_disabled");

  const staleErr = classifyBrowserActionError(
    new Error("stale_observation_id: Observation obs_1 superseded"),
    "click"
  );
  assert.equal(staleErr.kind, "stale_ref");

  const selectErr = classifyBrowserActionError(
    new Error("select_failed: No visible option matching 'Pro'"),
    "select"
  );
  assert.equal(selectErr.kind, "select_failed");

  // 2. Strategy recommendations
  assert.equal(
    recommendInteractionStrategy({
      ref: "e1",
      tag: "div",
      role: "textbox",
      text: "",
      label: "Prompt",
      contentEditable: true,
      editable: true,
    }),
    "fill_contenteditable"
  );
  assert.equal(
    recommendInteractionStrategy({
      ref: "e2",
      tag: "select",
      role: "combobox",
      text: "",
      label: "Plan",
    }),
    "select_native"
  );
  assert.equal(
    recommendInteractionStrategy({
      ref: "e3",
      tag: "button",
      role: "combobox",
      text: "Country",
      label: "Country",
      ariaHasPopup: "listbox",
      editable: false,
    }),
    "select_custom_combobox"
  );
  assert.equal(
    recommendInteractionStrategy({
      ref: "e4",
      tag: "button",
      role: "switch",
      text: "",
      label: "Dark Mode",
    }),
    "toggle_switch"
  );

  // 3. Editable candidate inference — unambiguous single contenteditable composer succeeds cleanly
  const singleComposer: ElementLikeForIntelligence[] = [
    { ref: "e1", tag: "button", role: "button", text: "New chat", label: "New chat" },
    {
      ref: "e2",
      tag: "div",
      role: "textbox",
      text: "",
      label: "",
      placeholder: "Ask anything",
      contentEditable: true,
      editable: true,
      regionType: "main",
    },
  ];
  const resolvedSingle = inferEditableTargetCandidate(singleComposer, {});
  assert.equal(resolvedSingle.element?.ref, "e2");
  assert.ok(resolvedSingle.confidence >= 0.8);

  // Competing editable fields without hint must refuse to guess
  const competingFields: ElementLikeForIntelligence[] = [
    { ref: "e1", tag: "input", role: "textbox", text: "", label: "Email", editable: true },
    { ref: "e2", tag: "input", role: "textbox", text: "", label: "Subject", editable: true },
  ];
  const ambiguousRes = inferEditableTargetCandidate(competingFields, {});
  assert.equal(ambiguousRes.element, null);
  assert.equal(ambiguousRes.ambiguousCandidates.length, 2);

  // Hint by placeholder selects the right field cleanly
  const byHint = inferEditableTargetCandidate(competingFields, { placeholder: "Subject" });
  assert.equal(byHint.element?.ref, "e2");

  // 4. Region and tab diffs
  const prevRegs: ObservedRegion[] = [{ id: "reg_1", type: "main", label: "Main", elementCount: 4 }];
  const nextRegs: ObservedRegion[] = [
    { id: "reg_1", type: "main", label: "Main", elementCount: 4 },
    { id: "reg_2", type: "right_panel", label: "Cart Drawer", elementCount: 3, isOverlay: true },
  ];
  const regDiff = buildRegionChangeSummary(prevRegs, nextRegs);
  assert.equal(regDiff.added.length, 1);
  assert.match(regDiff.summary, /right_panel \("Cart Drawer"\)/);

  const newTabs = detectNewTabsDiff(
    [{ url: "http://127.0.0.1:9999/main", index: 0 }],
    [
      { url: "http://127.0.0.1:9999/main", index: 0 },
      { url: "http://127.0.0.1:9999/popup", index: 1 },
    ]
  );
  assert.equal(newTabs.length, 1);
  assert.equal(newTabs[0].url, "http://127.0.0.1:9999/popup");

  console.log("[elementDiscoveryAndInteraction] Pure unit tests passed.");
}

async function startFixtureServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    res.setHeader("Content-Type", "text/html; charset=utf-8");

    if (urlPath === "/contenteditable") {
      res.end(`<!doctype html>
<html>
<head><title>Composer Page</title></head>
<body>
  <main>
    <h1>Modern Chat Composer</h1>
    <button type="button" aria-label="New thread">New Thread</button>
    <div id="composer" role="textbox" contenteditable="true" data-placeholder="Message assistant..." style="min-height:48px;border:1px solid #333;padding:8px;"></div>
    <button type="button" id="send-btn" onclick="document.getElementById('sent-out').textContent = document.getElementById('composer').innerText">Send</button>
    <div id="sent-out"></div>
  </main>
</body>
</html>`);
      return;
    }

    if (urlPath === "/universal") {
      res.end(`<!doctype html>
<html>
<head>
  <title>Universal Interactive Controls</title>
  <style>
    .hidden-box { display: none; }
    .drawer-panel { position: fixed; right: 0; top: 0; width: 300px; height: 100vh; background: #fff; border-left: 2px solid #222; padding: 16px; display: none; z-index: 50; }
    .drawer-panel.open { display: block; }
    .hover-menu { position: relative; display: inline-block; }
    .hover-dropdown { display: none; position: absolute; top: 100%; left: 0; background: #eee; padding: 8px; }
    .hover-menu:hover .hover-dropdown { display: block; }
    .blocker-overlay { position: fixed; left: 20px; top: 300px; width: 280px; height: 80px; background: rgba(0,0,0,0.85); color: #fff; z-index: 900; display: flex; align-items: center; justify-content: center; }
  </style>
</head>
<body>
  <header><nav aria-label="Top Nav"><a href="/contenteditable">Composer Link</a></nav></header>
  <main>
    <h1>Universal Playground</h1>
    <button type="button" id="icon-settings-btn" aria-label="Workspace Settings" onclick="document.getElementById('status-msg').textContent='Settings Opened'">
      <svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>
    </button>
    <button type="button" id="disabled-btn" disabled>Disabled Action</button>
    <div class="hidden-box"><button type="button">Hidden Secret</button></div>

    <section aria-label="Security Form">
      <label for="secret-pass">Password</label>
      <input id="secret-pass" type="password" name="password" />
      <label for="plan-select">Plan</label>
      <select id="plan-select">
        <option value="free">Free</option>
        <option value="pro">Pro Tier</option>
      </select>
      <div style="margin-top:8px;">
        <button id="aria-combo" type="button" role="combobox" aria-label="Region Selector" aria-haspopup="listbox" aria-expanded="false" onclick="document.getElementById('combo-list').style.display='block';this.setAttribute('aria-expanded','true')">Choose Region</button>
        <div id="combo-list" role="listbox" style="display:none;border:1px solid #444;padding:4px;">
          <div role="option" onclick="document.getElementById('aria-combo').textContent='Europe West';document.getElementById('combo-list').style.display='none';">Europe West</div>
          <div role="option" onclick="document.getElementById('aria-combo').textContent='Asia South';document.getElementById('combo-list').style.display='none';">Asia South</div>
        </div>
      </div>
      <button id="dark-switch" type="button" role="switch" aria-checked="false" aria-label="Dark Mode" onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked')==='true'?'false':'true')">Toggle Dark</button>
    </section>

    <article class="card"><h3>Alpha Card</h3><button type="button">Edit</button></article>
    <article class="card"><h3>Beta Card</h3><button type="button">Edit</button></article>

    <div class="clickable-tile" style="cursor:pointer;padding:10px;border:1px solid #888;width:180px;" onclick="document.getElementById('status-msg').textContent='Tile Activated'">Interactive Tile</div>

    <button type="button" id="open-drawer-btn" onclick="document.getElementById('right-drawer').classList.add('open')">Open Filters</button>
    <aside id="right-drawer" class="drawer-panel" role="dialog" aria-label="Filter Drawer">
      <h2>Filter Options</h2>
      <input id="drawer-keyword" placeholder="Filter keyword" />
      <button type="button" id="apply-drawer-btn" onclick="document.getElementById('status-msg').textContent='Filter Applied:' + document.getElementById('drawer-keyword').value">Apply Filter</button>
    </aside>

    <div class="hover-menu">
      <button type="button" id="hover-trigger" aria-haspopup="menu">More Actions</button>
      <div class="hover-dropdown" role="menu">
        <button type="button" role="menuitem" id="hover-revealed-item" onclick="document.getElementById('status-msg').textContent='Hovered Item Clicked'">Export CSV</button>
      </div>
    </div>

    <div style="margin-top:40px;position:relative;height:80px;">
      <button type="button" id="covered-btn" style="position:fixed;left:40px;top:320px;width:180px;height:40px;" onclick="document.getElementById('status-msg').textContent='Covered Button Clicked'">Covered Action</button>
      <div id="temp-blocker" class="blocker-overlay">Blocking Banner <button type="button" onclick="document.getElementById('temp-blocker').remove()">Dismiss</button></div>
    </div>

    <a href="/popup-target" target="_blank" rel="noopener">Open Popup Tab</a>

    <div id="status-msg" role="status">Ready</div>
  </main>
  <footer>
    <a href="/privacy">Privacy Policy Footer</a>
  </footer>
</body>
</html>`);
      return;
    }

    if (urlPath === "/shadow-and-frames") {
      res.end(`<!doctype html>
<html>
<head><title>Shadow DOM & Iframe Host</title></head>
<body>
  <main>
    <h1>Shadow DOM & Frame Test</h1>
    <zop-widget id="widget"></zop-widget>
    <iframe name="local_child" src="/child-frame" width="460" height="180"></iframe>
    <iframe name="sandbox_cross_origin" sandbox="allow-scripts" src="/child-frame" width="300" height="100"></iframe>
    <iframe name="blocked_frame" src="/blocked-xfo" width="300" height="80"></iframe>
    <div id="host-result"></div>
  </main>
  <script>
    class ZopWidget extends HTMLElement {
      connectedCallback() {
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = '<div style="padding:8px;border:1px solid #333;"><input id="shadow-inp" placeholder="Shadow input" /><button id="shadow-btn" type="button">Shadow Submit</button><span id="shadow-out"></span></div>';
        root.getElementById('shadow-btn').addEventListener('click', () => {
          root.getElementById('shadow-out').textContent = 'ShadowOK:' + root.getElementById('shadow-inp').value;
          document.getElementById('host-result').textContent = 'ShadowSaved';
        });
      }
    }
    customElements.define('zop-widget', ZopWidget);
  </script>
</body>
</html>`);
      return;
    }

    if (urlPath === "/child-frame") {
      res.end(`<!doctype html>
<html>
<body style="margin:8px;">
  <label for="frame-input">Frame Field</label>
  <input id="frame-input" placeholder="Inside iframe" />
  <button id="frame-btn" type="button" onclick="document.getElementById('frame-status').textContent='FrameOK:' + document.getElementById('frame-input').value">Submit Frame</button>
  <span id="frame-status">Idle</span>
  <iframe name="nested_grandchild" src="/grandchild-frame" width="300" height="60"></iframe>
</body>
</html>`);
      return;
    }

    if (urlPath === "/grandchild-frame") {
      res.end(`<!doctype html>
<html><body><button id="nested-btn" type="button" onclick="this.textContent='NestedOK'">Nested Action</button></body></html>`);
      return;
    }

    if (urlPath === "/blocked-xfo") {
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
      res.end(`<!doctype html><html><body><h1>Blocked</h1></body></html>`);
      return;
    }

    if (urlPath === "/popup-target") {
      res.end(`<!doctype html><html><head><title>New Tab Destination</title></head><body><h1>Popup Loaded</h1></body></html>`);
      return;
    }

    res.end(`<!doctype html><html><head><title>Home</title></head><body><h1>Index</h1></body></html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function runBrowserIntegrationTests(baseUrl: string): Promise<void> {
  const session = await createBrowserSession({
    taskId: "test-element-intelligence",
    ownerId: "test-owner",
    executionMode: "cloud",
    browserType: "managed",
    blockPrivateNetworks: false,
    headless: true,
    keepBrowserOpen: false,
  });

  try {
    // --- Suite A & B: contenteditable composer + missing ref/label auto-recovery ---
    await navigatePage(session, `${baseUrl}/contenteditable`);
    const ceObs = await observePage(session);
    const ceEl = ceObs.interactiveElements.find((e) => e.contentEditable);
    assert.ok(ceEl, "Expected contenteditable role=textbox composer to be discovered");
    assert.equal(ceEl.editable, true);

    // Trigger exact reported bug condition: fill without ref and without label
    const autoFillRes = await fillElement(session, {
      value: "Hello from Z-Operator!",
    });
    assert.equal(autoFillRes.autoRecoveredTarget, true);
    assert.equal(autoFillRes.fillMethod, "contenteditable_insert");
    assert.equal(autoFillRes.verified, true);
    assert.match(autoFillRes.valuePreview || "", /Hello from Z-Operator!/);

    // Also fill by placeholder hint
    const phFillRes = await fillElement(session, {
      placeholder: "Message assistant...",
      value: "Updated prompt via placeholder",
    });
    assert.equal(phFillRes.verified, true);
    assert.match(phFillRes.valuePreview || "", /Updated prompt via placeholder/);

    // --- Suite C: Universal elements, disambiguation, dynamic drawer, hover, combobox, switch, interception, new tab ---
    await navigatePage(session, `${baseUrl}/universal`);
    const uniObs = await observePage(session);

    // Footer excluded, hidden excluded, icon-only included, clickable tile included, identical Edit buttons disambiguated
    assert.ok(!uniObs.interactiveElements.some((e) => e.text.includes("Privacy Policy Footer")));
    assert.ok(!uniObs.interactiveElements.some((e) => e.text.includes("Hidden Secret")));
    assert.ok(uniObs.interactiveElements.some((e) => e.label === "Workspace Settings" && e.hasIconOnly));
    assert.ok(uniObs.interactiveElements.some((e) => e.text === "Interactive Tile"));

    const editBtns = uniObs.interactiveElements.filter((e) => e.text === "Edit");
    assert.equal(editBtns.length, 2, "Expected both identical Edit buttons to be discovered");
    assert.ok(editBtns.every((e) => Boolean(e.nearbyContext)), "Expected disambiguating context on identical buttons");

    // Multiple editable inputs exist on /universal -> missing ref/label MUST NOT guess blindly
    await assert.rejects(
      () => fillElement(session, { value: "ambiguous test" }),
      (err: unknown) => {
        assert.ok(err instanceof DomRefMismatchError);
        assert.ok(err.refreshedObservation, "Expected refreshedObservation attached for recovery");
        return true;
      }
    );

    // Password value must be redacted in FillElementResult
    const pwdEl = uniObs.interactiveElements.find((e) => e.type === "password");
    assert.ok(pwdEl);
    const pwdFill = await fillElement(session, { ref: pwdEl.ref, value: "SuperSecret123!" });
    assert.equal(pwdFill.valuePreview, "[REDACTED]");

    // Disabled click rejected cleanly
    const disabledBtn = uniObs.interactiveElements.find((e) => e.disabled && e.text === "Disabled Action");
    assert.ok(disabledBtn);
    await assert.rejects(
      () => clickElement(session, { ref: disabledBtn.ref }),
      /disabled/i
    );

    // Native <select> & ARIA combobox & ARIA switch
    const selectEl = uniObs.interactiveElements.find((e) => e.tag === "select");
    assert.ok(selectEl);
    const selRes = await selectOption(session, { ref: selectEl.ref, value: "pro" });
    assert.equal(selRes.selected, "pro");

    const comboEl = uniObs.interactiveElements.find((e) => e.role === "combobox" && e.tag === "button");
    assert.ok(comboEl);
    await selectOption(session, { ref: comboEl.ref, value: "Europe West" });

    const switchEl = uniObs.interactiveElements.find((e) => e.role === "switch");
    assert.ok(switchEl);
    const switchRes = await setCheckbox(session, { ref: switchEl.ref, checked: true });
    assert.equal(switchRes.checked, true);

    // Dynamic right-side drawer detection
    const openDrawerBtn = uniObs.interactiveElements.find((e) => e.id === "open-drawer-btn");
    assert.ok(openDrawerBtn);
    await clickElement(session, { ref: openDrawerBtn.ref });
    const drawerObs = await observePage(session);
    assert.ok(
      drawerObs.regions?.some((r) => r.type === "dialog" || r.type === "right_panel" || r.type === "drawer"),
      "Expected dynamically opened drawer region to be detected"
    );
    const drawerInput = drawerObs.interactiveElements.find((e) => e.id === "drawer-keyword");
    assert.ok(drawerInput, "Expected newly opened drawer input to be discovered");
    await fillElement(session, { ref: drawerInput.ref, value: "Sony" });

    // Hover action reveals hover menuitem
    const hoverTrigger = drawerObs.interactiveElements.find((e) => e.id === "hover-trigger");
    assert.ok(hoverTrigger);
    const hovered = await hoverElement(session, { ref: hoverTrigger.ref });
    const revealedMenuItem = hovered.refreshedObservation.interactiveElements.find(
      (e) => e.id === "hover-revealed-item"
    );
    assert.ok(revealedMenuItem, "Expected hover to reveal Export CSV menuitem");

    // Click interception detection -> must refuse instead of force-clicking through banner, then succeed after dismiss
    const preBlockObs = await observePage(session);
    const coveredBtn = preBlockObs.interactiveElements.find((e) => e.id === "covered-btn");
    assert.ok(coveredBtn);
    await assert.rejects(
      () => clickElement(session, { ref: coveredBtn.ref }),
      /click_intercepted/i
    );
    const dismissBtn = preBlockObs.interactiveElements.find((e) => e.text === "Dismiss");
    assert.ok(dismissBtn);
    await clickElement(session, { ref: dismissBtn.ref });
    const postDismissObs = await observePage(session);
    const uncoveredBtn = postDismissObs.interactiveElements.find((e) => e.id === "covered-btn");
    assert.ok(uncoveredBtn);
    const unblockedClick = await clickElement(session, { ref: uncoveredBtn.ref });
    assert.equal(unblockedClick.outcomeVerified, true);

    // New tab opened via target="_blank" link
    const popupObs = await observePage(session);
    const popupLink = popupObs.interactiveElements.find((e) => e.text === "Open Popup Tab");
    assert.ok(popupLink);
    await clickElement(session, { ref: popupLink.ref });
    const afterTabObs = await observePage(session);
    assert.ok(afterTabObs.tabs.length >= 2, "Expected new tab to be tracked");
    assert.ok(afterTabObs.url.includes("/popup-target"), "Expected active tab to switch to new popup");

    // --- Suite D: Open Shadow DOM + Same-Origin & Nested Iframes + Cross-Origin Sandbox Frame ---
    await navigatePage(session, `${baseUrl}/shadow-and-frames`);
    const sfObs = await observePage(session);
    assert.ok((sfObs.shadowRootsInspected || 0) >= 1, "Expected open Shadow DOM root inspected");
    assert.ok((sfObs.framesInspected || 0) >= 1, "Expected accessible child frames inspected");

    const shadowInput = sfObs.interactiveElements.find((e) => e.inShadowDom && e.id === "shadow-inp");
    const shadowBtn = sfObs.interactiveElements.find((e) => e.inShadowDom && e.id === "shadow-btn");
    assert.ok(shadowInput && shadowBtn, "Expected Shadow DOM input and button discovered");
    await fillElement(session, { ref: shadowInput.ref, value: "ShadowVal" });
    await clickElement(session, { ref: shadowBtn.ref });

    const frameInput = sfObs.interactiveElements.find((e) => e.framePath && e.id === "frame-input");
    const frameBtn = sfObs.interactiveElements.find((e) => e.framePath && e.id === "frame-btn");
    const nestedBtn = sfObs.interactiveElements.find((e) => e.framePath && e.id === "nested-btn");
    assert.ok(frameInput && frameBtn, "Expected same-origin iframe controls discovered");
    assert.ok(nestedBtn, "Expected nested grandchild iframe button discovered");

    await fillElement(session, { ref: frameInput.ref, value: "IframeVal" });
    const frameClickRes = await clickElement(session, { ref: frameBtn.ref });
    assert.ok(frameClickRes.resolvedRef);
    assert.equal(frameClickRes.outcomeVerified, true, "Expected iframe click outcome to be verified");

    assert.ok(
      (sfObs.inaccessibleFrames || []).length >= 1,
      "Expected blocked cross-origin/XFO iframe to be honestly reported in inaccessibleFrames"
    );

    console.log("[elementDiscoveryAndInteraction] Real browser integration tests passed.");
  } finally {
    await closeBrowserSession(session.id).catch(() => {});
  }
}

async function main(): Promise<void> {
  const prevEnv = snapshotEnv();
  const tmpDir = createTempProfileDir("zop-el-intel-");
  const profileDir = path.join(tmpDir, "profile");
  const browserConfig = await resolveTestBrowserConfig({
    persistentBrowser: false,
    profileDir,
    preferCloudOnLinux: true,
    headlessDefault: true,
  });
  const fixture = await startFixtureServer();

  try {
    applyEnv(browserConfig.envVars);
    logTestBrowserDiagnostics("elementDiscoveryAndInteraction", browserConfig, profileDir);
    runPureIntelligenceUnitTests();
    await runBrowserIntegrationTests(fixture.baseUrl);
    console.log("ALL ELEMENT DISCOVERY & INTERACTION TESTS PASSED!");
  } finally {
    await fixture.close().catch(() => {});
    restoreEnv(prevEnv);
    await removeDirSafely(tmpDir);
  }
}

main().catch((err) => {
  console.error("ELEMENT DISCOVERY & INTERACTION TEST FAILED:", err);
  process.exit(1);
});
