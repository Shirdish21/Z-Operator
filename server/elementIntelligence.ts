/**
 * Universal Web Element Detection, Disambiguation, Strategy Selection &
 * Structured Error Recovery helpers for Z-Operator.
 *
 * Pure, framework-agnostic TypeScript module shared by `browserController.ts`,
 * `domRefValidation.ts`, `agent.ts`, and automated regression tests.
 */

export type ObservedRegionType =
  | "modal"
  | "dialog"
  | "left_panel"
  | "right_panel"
  | "drawer"
  | "sidebar"
  | "popover"
  | "menu"
  | "notification"
  | "nav"
  | "header"
  | "main"
  | "form"
  | "iframe"
  | "shadow_host"
  | "footer";

export type ElementSourceLayer =
  | "semantic_dom"
  | "dom_structure"
  | "accessibility"
  | "visual_region";

export type InteractionStrategy =
  | "fill"
  | "fill_contenteditable"
  | "click"
  | "select_native"
  | "select_custom_combobox"
  | "check"
  | "toggle_switch"
  | "hover"
  | "press_key"
  | "scroll"
  | "upload_file";

export type BrowserActionErrorKind =
  | "missing_target"
  | "malformed_action"
  | "invalid_ref"
  | "stale_ref"
  | "ambiguous_target"
  | "element_not_found"
  | "element_not_visible"
  | "element_disabled"
  | "click_intercepted"
  | "detached_element"
  | "fill_failed"
  | "select_failed"
  | "frame_access_denied"
  | "popup_or_modal_blocking"
  | "navigation_timeout"
  | "timeout"
  | "unknown";

export interface ElementBoundingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ObservedRegion {
  id: string;
  type: ObservedRegionType;
  label: string;
  rect?: ElementBoundingRect;
  elementCount: number;
  isOverlay?: boolean;
  framePath?: string;
}

export interface ElementLikeForIntelligence {
  ref: string;
  tag: string;
  role: string;
  text: string;
  label: string;
  placeholder?: string;
  name?: string;
  inputType?: string;
  href?: string;
  valuePreview?: string;
  disabled?: boolean;
  editable?: boolean;
  contentEditable?: boolean;
  clickable?: boolean;
  inFooter?: boolean;
  regionId?: string;
  regionType?: ObservedRegionType;
  regionLabel?: string;
  framePath?: string;
  inShadowDom?: boolean;
  nearbyContext?: string;
  ariaExpanded?: boolean | null;
  ariaChecked?: boolean | string | null;
  ariaSelected?: boolean | null;
  ariaHasPopup?: string | null;
  hasIconOnly?: boolean;
  rect?: ElementBoundingRect;
  sourceLayer?: ElementSourceLayer;
}

export interface ClassifiedActionError {
  kind: BrowserActionErrorKind;
  retryable: boolean;
  shouldReobserve: boolean;
  shouldRequestHuman: boolean;
  recoveryStrategy: string;
  message: string;
}

export interface EditableTargetHint {
  ref?: string;
  label?: string;
  placeholder?: string;
  text?: string;
  name?: string;
  role?: string;
  focusedElementRef?: string | null;
}

export interface EditableTargetCandidateResult {
  element: ElementLikeForIntelligence | null;
  confidence: number;
  reason: string;
  ambiguousCandidates: ElementLikeForIntelligence[];
}

export interface TabLike {
  url: string;
  title?: string;
  index?: number;
  isActive?: boolean;
}

function normalizeMatchText(value?: string | null): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isEditableTagOrRole(el: ElementLikeForIntelligence): boolean {
  if (el.disabled) return false;
  if (el.editable || el.contentEditable) return true;
  const tag = (el.tag || "").toLowerCase();
  const role = (el.role || "").toLowerCase();
  const inputType = (el.inputType || "").toLowerCase();

  if (tag === "textarea") return true;
  if (tag === "input") {
    const nonTextTypes = new Set([
      "hidden",
      "checkbox",
      "radio",
      "submit",
      "button",
      "reset",
      "image",
      "file",
      "range",
      "color",
    ]);
    return !nonTextTypes.has(inputType);
  }
  return role === "textbox" || role === "searchbox" || role === "combobox";
}

/**
 * Classifies raw browser action errors into structured, actionable categories
 * so the agent loop can choose bounded, sensible recovery strategies instead
 * of retrying identical failing arguments blindly.
 */
export function classifyBrowserActionError(
  error: unknown,
  toolName?: string
): ClassifiedActionError {
  const errObj = error as { name?: string; message?: string; code?: string; kind?: string } | null;
  const rawMessage = String(errObj?.message || error || "Unknown browser action error").trim();
  const lower = rawMessage.toLowerCase();
  const name = String(errObj?.name || "");
  const explicitKind = String(errObj?.kind || "").toLowerCase();

  if (
    explicitKind === "missing_target" ||
    /requires either 'ref' or 'label'|missing target|no target element specified|without ref or label/i.test(
      rawMessage
    )
  ) {
    return {
      kind: "missing_target",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Observe the latest page elements (including contenteditable/role=textbox/iframes/shadow DOM) and retry with an explicit ref or label/placeholder from the fresh observation.",
      message: rawMessage,
    };
  }

  if (
    /missing required.*value|invalid action arguments|malformed action|expected non-empty/i.test(
      rawMessage
    )
  ) {
    return {
      kind: "malformed_action",
      retryable: false,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Fix the action arguments to match the tool schema before calling again.",
      message: rawMessage,
    };
  }

  if (
    explicitKind === "click_intercepted" ||
    /intercepts pointer events|click_intercepted|obscured by|covered by overlay/i.test(rawMessage)
  ) {
    return {
      kind: "click_intercepted",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "An overlay, banner, modal, or sticky element is covering the target. Dismiss/close the obstructing control or scroll the target clear before retrying — do not force-click through blockers.",
      message: rawMessage,
    };
  }

  if (
    explicitKind === "ambiguous_target" ||
    /ambiguous|multiple elements matched|multiple matching|duplicate ref/i.test(rawMessage)
  ) {
    return {
      kind: "ambiguous_target",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Use a specific unique ref from the latest observation and disambiguate using region/panel context or nearby text.",
      message: rawMessage,
    };
  }

  if (
    explicitKind === "stale_ref" ||
    /stale obs|observation .* superseded|stale ref|ref .* no longer matches|url changed since observation/i.test(
      rawMessage
    )
  ) {
    return {
      kind: "stale_ref",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "The DOM changed since the previous observation. Select a target strictly from the refreshed observation.",
      message: rawMessage,
    };
  }

  if (
    explicitKind === "detached_element" ||
    /detached from the dom|element is not attached|execution context was destroyed|node is detached/i.test(
      rawMessage
    )
  ) {
    return {
      kind: "detached_element",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "The target element re-rendered or was removed. Re-observe the updated DOM and pick the current ref.",
      message: rawMessage,
    };
  }

  if (
    explicitKind === "element_disabled" ||
    /element is disabled|element is not enabled|control is disabled|aria-disabled/i.test(rawMessage)
  ) {
    return {
      kind: "element_disabled",
      retryable: false,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "The control is currently disabled. Satisfy prerequisite inputs/checkboxes/selections first or verify why it is disabled.",
      message: rawMessage,
    };
  }

  if (
    explicitKind === "element_not_visible" ||
    /element is not visible|not visible|zero size|display: none|hidden element/i.test(rawMessage)
  ) {
    return {
      kind: "element_not_visible",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Scroll the container, hover/open the parent menu, drawer, or tab that reveals the element, then re-observe.",
      message: rawMessage,
    };
  }

  if (
    explicitKind === "frame_access_denied" ||
    /cross-origin frame|securityerror|blocked a frame with origin|frame.*inaccessible|closed shadow/i.test(
      rawMessage
    )
  ) {
    return {
      kind: "frame_access_denied",
      retryable: false,
      shouldReobserve: false,
      shouldRequestHuman: true,
      recoveryStrategy:
        "This content lives inside a restricted cross-origin iframe or closed shadow root. Avoid repeated retries; try keyboard navigation, page-level search, or request human assistance if essential.",
      message: rawMessage,
    };
  }

  if (
    name === "DomRefMismatchError" ||
    explicitKind === "invalid_ref" ||
    /no element found for ref|ref .* not found|invalid ref|unknown ref|mismatched ref|role mismatch|label mismatch/i.test(
      rawMessage
    )
  ) {
    return {
      kind: "invalid_ref",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Never reuse or invent element refs. Read the fresh observation carefully and pick a verified ref with matching tag/role/label.",
      message: rawMessage,
    };
  }

  if (
    /navigation timeout|net::err_|err_aborted|page\.goto.*timeout/i.test(rawMessage)
  ) {
    return {
      kind: "navigation_timeout",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Navigation took too long. Re-observe whether the page partially loaded, check URL, or retry once with caution.",
      message: rawMessage,
    };
  }

  if (
    explicitKind === "fill_failed" ||
    /fill_failed|cannot fill|fill failed|value did not persist|did not accept text|did not accept the entered value|not editable/i.test(
      rawMessage
    )
  ) {
    return {
      kind: "fill_failed",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Click/focus the editor container first or verify it accepts text input, then retry entering text once on the refreshed ref.",
      message: rawMessage,
    };
  }

  if (
    explicitKind === "select_failed" ||
    /select_failed|did not find option|no option matching|no visible option matching|selectoption|select failed/i.test(
      rawMessage
    )
  ) {
    return {
      kind: "select_failed",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Verify the dropdown options by opening/clicking the trigger control and selecting the visible option label.",
      message: rawMessage,
    };
  }

  if (
    /element not found|no matching|could not find.*element|no visible editable/i.test(rawMessage)
  ) {
    return {
      kind: "element_not_found",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Scroll, switch tabs, open the relevant panel/menu/drawer, or re-observe to reveal the element before retrying.",
      message: rawMessage,
    };
  }

  if (/timeout|timed out/i.test(rawMessage) || name === "TimeoutError") {
    return {
      kind: "timeout",
      retryable: true,
      shouldReobserve: true,
      shouldRequestHuman: false,
      recoveryStrategy:
        "Wait briefly or re-observe the page state before attempting an alternative interaction.",
      message: rawMessage,
    };
  }

  if (/blocking popup|modal overlay detected|captcha|mfa|two-factor/i.test(lower)) {
    return {
      kind: "popup_or_modal_blocking",
      retryable: false,
      shouldReobserve: true,
      shouldRequestHuman: true,
      recoveryStrategy:
        "Pause for user interaction or dismiss the blocking dialog safely before proceeding.",
      message: rawMessage,
    };
  }

  return {
    kind: "unknown",
    retryable: true,
    shouldReobserve: true,
    shouldRequestHuman: false,
    recoveryStrategy:
      "Re-observe the current page and try a different verified element or strategy instead of repeating the exact same action.",
    message: rawMessage,
  };
}

/**
 * Recommends the most reliable interaction strategy for a discovered element.
 */
export function recommendInteractionStrategy(
  el: ElementLikeForIntelligence
): InteractionStrategy {
  const tag = (el.tag || "").toLowerCase();
  const role = (el.role || "").toLowerCase();
  const inputType = (el.inputType || "").toLowerCase();

  if (inputType === "file") return "upload_file";
  if (tag === "select") return "select_native";
  if (role === "combobox" && el.ariaHasPopup && !el.editable) {
    return "select_custom_combobox";
  }
  if (role === "switch") return "toggle_switch";
  if (inputType === "checkbox" || inputType === "radio" || role === "checkbox" || role === "radio") {
    return "check";
  }
  if (el.contentEditable) return "fill_contenteditable";
  if (isEditableTagOrRole(el)) return "fill";
  if (role === "slider" || inputType === "range") return "press_key";
  if (el.ariaHasPopup === "menu" && el.hasIconOnly) return "click";
  return "click";
}

function scoreEditableMatch(
  el: ElementLikeForIntelligence,
  hint: EditableTargetHint
): { score: number; reason: string } {
  const label = normalizeMatchText(el.label);
  const text = normalizeMatchText(el.text);
  const placeholder = normalizeMatchText(el.placeholder);
  const name = normalizeMatchText(el.name);
  const role = normalizeMatchText(el.role);
  const nearby = normalizeMatchText(el.nearbyContext);
  const haystack = [label, placeholder, name, text, nearby].filter(Boolean).join(" ");

  const hintLabel = normalizeMatchText(hint.label);
  const hintPlaceholder = normalizeMatchText(hint.placeholder);
  const hintText = normalizeMatchText(hint.text);
  const hintName = normalizeMatchText(hint.name);
  const hintRole = normalizeMatchText(hint.role);
  const queries = [hintLabel, hintPlaceholder, hintText, hintName].filter(Boolean);

  let score = 0;
  const reasons: string[] = [];

  if (hint.focusedElementRef && el.ref === hint.focusedElementRef) {
    score += 40;
    reasons.push("currently focused");
  }

  if (hintPlaceholder) {
    if (placeholder === hintPlaceholder) {
      score += 100;
      reasons.push("exact placeholder match");
    } else if (placeholder && (placeholder.includes(hintPlaceholder) || hintPlaceholder.includes(placeholder))) {
      score += 72;
      reasons.push("partial placeholder match");
    } else if (label === hintPlaceholder || name === hintPlaceholder) {
      score += 80;
      reasons.push("placeholder matches label/name");
    } else if (haystack.includes(hintPlaceholder)) {
      score += 55;
      reasons.push("context contains placeholder");
    }
  }

  if (hintLabel) {
    if (label === hintLabel) {
      score += 100;
      reasons.push("exact label match");
    } else if (label && (label.includes(hintLabel) || hintLabel.includes(label))) {
      score += 75;
      reasons.push("partial label match");
    } else if (placeholder === hintLabel || name === hintLabel) {
      score += 80;
      reasons.push("label matches placeholder/name");
    } else if (haystack.includes(hintLabel)) {
      score += 55;
      reasons.push("context contains label");
    }
  }

  if (hintName) {
    if (name === hintName) {
      score += 95;
      reasons.push("exact name match");
    } else if (name && name.includes(hintName)) {
      score += 60;
      reasons.push("partial name match");
    }
  }

  if (hintText) {
    if (label === hintText || placeholder === hintText || text === hintText) {
      score += 85;
      reasons.push("text matches label/placeholder");
    } else if (haystack.includes(hintText)) {
      score += 50;
      reasons.push("context contains text");
    }
  }

  if (hintRole && (role === hintRole || el.tag.toLowerCase() === hintRole)) {
    score += 20;
    reasons.push("role match");
  }

  // Soft priority for main/dialog/form editable fields over header/footer noise when tied
  if (score > 0 || queries.length === 0) {
    if (el.regionType === "modal" || el.regionType === "dialog") {
      score += 12;
      reasons.push("inside active dialog");
    } else if (el.regionType === "form" || el.regionType === "main") {
      score += 8;
    } else if (el.regionType === "right_panel" || el.regionType === "left_panel" || el.regionType === "drawer") {
      score += 6;
    }
    if (el.inFooter) {
      score -= 30;
    }
  }

  // Composer / prompt-box boost only when there is no explicit conflicting hint
  if (
    queries.length === 0 &&
    (el.contentEditable || el.tag.toLowerCase() === "textarea" || role === "textbox" || role === "searchbox")
  ) {
    score += 15;
    reasons.push("primary text input");
  }

  return {
    score,
    reason: reasons.length > 0 ? reasons.join(", ") : "visible editable control",
  };
}

/**
 * Safely resolves an editable target when `fill` is invoked without a valid `ref`
 * (or with `placeholder`/`text`/`name`/`role` instead of `label`).
 *
 * Strictly refuses to guess when multiple editable controls compete closely —
 * returning `ambiguousCandidates` so the caller can report honestly and re-observe.
 */
export function inferEditableTargetCandidate(
  elements: ElementLikeForIntelligence[],
  hint: EditableTargetHint
): EditableTargetCandidateResult {
  const editables = elements.filter((el) => isEditableTagOrRole(el) && !el.disabled);
  if (editables.length === 0) {
    return {
      element: null,
      confidence: 0,
      reason: "No visible enabled editable elements found on the page.",
      ambiguousCandidates: [],
    };
  }

  const hasExplicitHint = Boolean(
    normalizeMatchText(hint.label) ||
      normalizeMatchText(hint.placeholder) ||
      normalizeMatchText(hint.text) ||
      normalizeMatchText(hint.name) ||
      normalizeMatchText(hint.role)
  );

  // If no hint at all, only auto-select if there is exactly ONE editable control
  // (or exactly ONE focused editable control).
  if (!hasExplicitHint) {
    if (hint.focusedElementRef) {
      const focused = editables.find((el) => el.ref === hint.focusedElementRef);
      if (focused) {
        return {
          element: focused,
          confidence: 0.9,
          reason: "single currently focused editable control",
          ambiguousCandidates: [],
        };
      }
    }
    if (editables.length === 1) {
      return {
        element: editables[0],
        confidence: 0.88,
        reason: "only visible editable control on the page",
        ambiguousCandidates: [],
      };
    }
    // Check if there is exactly ONE non-footer contenteditable/textarea inside modal/dialog
    const modalEditables = editables.filter(
      (el) => (el.regionType === "modal" || el.regionType === "dialog") && !el.inFooter
    );
    if (modalEditables.length === 1) {
      return {
        element: modalEditables[0],
        confidence: 0.82,
        reason: "only editable control inside active dialog",
        ambiguousCandidates: [],
      };
    }
    return {
      element: null,
      confidence: 0,
      reason: `Multiple (${editables.length}) editable controls are visible and no target ref/label was provided.`,
      ambiguousCandidates: editables.slice(0, 6),
    };
  }

  const scored = editables
    .map((el) => ({ el, ...scoreEditableMatch(el, hint) }))
    .filter((entry) => entry.score >= 50 || (Boolean(hint.role) && editables.length === 1 && entry.score >= 20))
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return {
      element: null,
      confidence: 0,
      reason: "No editable element matched the provided target hint.",
      ambiguousCandidates: editables.slice(0, 5),
    };
  }

  const top = scored[0];
  const second = scored[1];
  if (second && Math.abs(top.score - second.score) < 12) {
    return {
      element: null,
      confidence: 0.4,
      reason: `Ambiguous target: multiple editable controls matched similarly (${top.el.ref}, ${second.el.ref}).`,
      ambiguousCandidates: scored.slice(0, 5).map((s) => s.el),
    };
  }

  const confidence = Math.min(0.99, Math.max(0.55, top.score / 110));
  return {
    element: top.el,
    confidence,
    reason: top.reason,
    ambiguousCandidates: [],
  };
}

/**
 * Summarizes newly opened or closed regions/panels/drawers/modals between steps.
 */
export function buildRegionChangeSummary(
  prevRegions: ObservedRegion[] = [],
  nextRegions: ObservedRegion[] = []
): { added: ObservedRegion[]; removed: ObservedRegion[]; summary: string } {
  const keyOf = (r: ObservedRegion) =>
    `${r.type}::${normalizeMatchText(r.label)}::${r.framePath || "main"}`;
  const prevKeys = new Set(prevRegions.map(keyOf));
  const nextKeys = new Set(nextRegions.map(keyOf));

  const added = nextRegions.filter((r) => !prevKeys.has(keyOf(r)));
  const removed = prevRegions.filter((r) => !nextKeys.has(keyOf(r)));

  const parts: string[] = [];
  if (added.length > 0) {
    parts.push(
      `New regions/panels opened: ${added
        .slice(0, 5)
        .map((r) => `${r.type}${r.label ? ` ("${r.label}")` : ""} [${r.elementCount} controls]`)
        .join(", ")}`
    );
  }
  if (removed.length > 0) {
    parts.push(
      `Regions closed: ${removed
        .slice(0, 3)
        .map((r) => `${r.type}${r.label ? ` ("${r.label}")` : ""}`)
        .join(", ")}`
    );
  }
  return {
    added,
    removed,
    summary: parts.join(" | "),
  };
}

/**
 * Detects newly opened browser tabs/popups compared to the prior observation.
 */
export function detectNewTabsDiff(
  prevTabs: TabLike[] = [],
  nextTabs: TabLike[] = []
): TabLike[] {
  const prevUrls = new Set(prevTabs.map((t) => t.url));
  return nextTabs.filter((t) => t.url && !prevUrls.has(t.url));
}

/**
 * Formats a single interactive element into a compact, disambiguated prompt line
 * that preserves region, frame, shadow DOM, editability, state, and nearby context.
 */
export function formatElementSummaryLine(
  el: ElementLikeForIntelligence,
  focusedElementRef?: string | null
): string {
  const flags: string[] = [];
  if (el.disabled) flags.push("disabled");
  if (el.contentEditable) flags.push("contenteditable");
  else if (el.editable) flags.push("editable");
  if (el.inShadowDom) flags.push("shadowDOM");
  if (el.framePath) flags.push(`frame:${el.framePath}`);
  if (el.regionType && el.regionType !== "main") {
    flags.push(
      el.regionLabel ? `in:${el.regionType}("${el.regionLabel.slice(0, 28)}")` : `in:${el.regionType}`
    );
  }
  if (el.hasIconOnly) flags.push("icon");
  if (el.ariaExpanded === true) flags.push("expanded");
  else if (el.ariaExpanded === false) flags.push("collapsed");
  if (el.ariaSelected === true) flags.push("selected");
  if (el.ariaChecked === true || el.ariaChecked === "true") flags.push("checked");
  if (el.ariaHasPopup) flags.push(`popup:${el.ariaHasPopup}`);
  if (focusedElementRef && el.ref === focusedElementRef) flags.push("FOCUSED");

  const labelText = (el.label || el.text || el.placeholder || el.name || "(unlabeled)")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
  const typeBit = el.inputType ? ` type=${el.inputType}` : "";
  const placeholderBit =
    el.placeholder && el.placeholder !== labelText
      ? ` placeholder="${el.placeholder.slice(0, 40)}"`
      : "";
  const valueBit = el.valuePreview ? ` value="${el.valuePreview.slice(0, 35)}"` : "";
  const hrefBit = el.href ? ` -> ${el.href.slice(0, 55)}` : "";
  const ctxBit = el.nearbyContext ? ` ctx="${el.nearbyContext.slice(0, 55)}"` : "";
  const flagBit = flags.length > 0 ? ` {${flags.join(", ")}}` : "";

  return `[${el.ref}] <${el.tag}${typeBit}> role=${el.role} "${labelText}"${placeholderBit}${valueBit}${hrefBit}${ctxBit}${flagBit}`;
}
