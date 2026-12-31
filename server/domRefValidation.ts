import { unwrapAndNormalizeUrl } from "./researchUtils.ts";

export interface ExpectedTargetFingerprint {
  ref?: string;
  obsId?: string;
  expectedUrl?: string;
  tag?: string;
  role?: string;
  type?: string;
  label?: string;
  text?: string;
  href?: string;
  name?: string;
  placeholder?: string;
  id?: string;
  dataTestId?: string;
  inFooter?: boolean;
  editable?: boolean;
  contentEditable?: boolean;
  regionType?: string;
  framePath?: string;
  inShadowDom?: boolean;
}

export interface ResolvedElementSnapshot {
  matchCount: number;
  connected: boolean;
  visible: boolean;
  disabled: boolean;
  inFooter: boolean;
  obsId: string | null;
  ref: string | null;
  tag: string;
  role: string;
  type: string;
  label: string;
  text: string;
  href: string | null;
  name: string | null;
  placeholder: string | null;
  id: string | null;
  dataTestId: string | null;
  ariaExpanded?: string | null;
  ariaPressed?: string | null;
  ariaSelected?: string | null;
  checked?: boolean;
  editable?: boolean;
  contentEditable?: boolean;
  framePath?: string | null;
  inShadowDom?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  hiddenReason?: string | null;
}

export interface DomRefValidationResult {
  ok: boolean;
  reason: string;
  mismatchFields: string[];
  score: number;
}

export interface DomRefDebugEntry {
  timestamp: string;
  phase: "validate" | "fallback" | "click_verify" | "fill" | "select" | "check";
  ref: string | null;
  obsId: string | null;
  currentObsId: string | null;
  url: string;
  expectedTarget: ExpectedTargetFingerprint;
  actualTarget: Partial<ResolvedElementSnapshot> | null;
  resolutionMethod: "direct_ref" | "fallback_href" | "fallback_role_name" | "fallback_text" | "fallback_attrs" | "direct_role_name" | "direct_text" | "direct_label" | "unresolved";
  fallbackUsed: boolean;
  reason: string;
  outcomeVerified?: boolean;
  outcomeSignals?: string[];
}

export class DomRefMismatchError extends Error {
  public readonly ref: string | null;
  public readonly reason: string;
  public readonly expectedTarget: ExpectedTargetFingerprint;
  public readonly actualTarget: Partial<ResolvedElementSnapshot> | null;
  public readonly debugEntry: DomRefDebugEntry;
  public readonly refreshedObservation?: unknown;

  constructor(params: {
    message: string;
    ref: string | null;
    reason: string;
    expectedTarget: ExpectedTargetFingerprint;
    actualTarget: Partial<ResolvedElementSnapshot> | null;
    debugEntry: DomRefDebugEntry;
    refreshedObservation?: unknown;
  }) {
    super(params.message);
    this.name = "DomRefMismatchError";
    this.ref = params.ref;
    this.reason = params.reason;
    this.expectedTarget = params.expectedTarget;
    this.actualTarget = params.actualTarget;
    this.debugEntry = params.debugEntry;
    this.refreshedObservation = params.refreshedObservation;
  }
}

export function normalizeMatchText(raw: string | null | undefined): string {
  return String(raw || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeComparableUrl(raw: string | null | undefined, baseUrl?: string): string {
  if (!raw) return "";
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === "#" || /^javascript:/i.test(trimmed)) return "";
  try {
    const unwrapped = /^https?:\/\//i.test(trimmed)
      ? unwrapAndNormalizeUrl(trimmed, baseUrl)
      : baseUrl
        ? unwrapAndNormalizeUrl(new URL(trimmed, baseUrl).toString(), baseUrl)
        : trimmed;
    const parsed = new URL(unwrapped);
    parsed.hash = "";
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return trimmed.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
  }
}

export function normalizeRoleForCompare(role: string | null | undefined, tag: string | null | undefined): string {
  const r = String(role || "").trim().toLowerCase();
  const t = String(tag || "").trim().toLowerCase();
  if (r) return r;
  if (t === "a") return "link";
  if (t === "button" || t === "summary") return "button";
  if (t === "select") return "combobox";
  if (t === "textarea") return "textbox";
  return t;
}

export function textSimilarityScore(expectedRaw: string, actualRaw: string): number {
  const exp = normalizeMatchText(expectedRaw);
  const act = normalizeMatchText(actualRaw);
  if (!exp && !act) return 1;
  if (!exp || !act) return 0;
  if (exp === act) return 1;
  if (act.includes(exp) || exp.includes(act)) {
    const shorter = Math.min(exp.length, act.length);
    const longer = Math.max(exp.length, act.length);
    // Avoid matching a tiny 1-2 char snippet inside a giant unrelated sentence
    if (shorter >= 3 && shorter / longer >= 0.3) {
      return Math.max(0.72, shorter / longer);
    }
    if (exp === act) return 1;
    // Allow substring containment for short button/link labels when one wraps the other closely
    if (shorter >= 4 && act.includes(exp)) return 0.78;
    return 0.4;
  }
  const expTokens = new Set(exp.split(" ").filter((w) => w.length >= 2));
  const actTokens = new Set(act.split(" ").filter((w) => w.length >= 2));
  if (expTokens.size === 0 || actTokens.size === 0) return 0;
  let overlap = 0;
  for (const tok of expTokens) {
    if (actTokens.has(tok)) overlap++;
  }
  return overlap / expTokens.size;
}

export function rolesAreCompatible(expectedRole: string, actualRole: string, expectedTag?: string, actualTag?: string): boolean {
  const er = normalizeRoleForCompare(expectedRole, expectedTag);
  const ar = normalizeRoleForCompare(actualRole, actualTag);
  if (!er || !ar) return true;
  if (er === ar) return true;
  const groups = [
    new Set(["input", "textbox", "searchbox", "combobox", "textarea", "div", "p"]),
    new Set(["button", "submit", "menuitem", "summary", "tab"]),
    new Set(["link", "a"]),
    new Set(["checkbox", "switch", "menuitemcheckbox"]),
    new Set(["radio", "menuitemradio"]),
  ];
  // Do not treat generic `div`/`p` as compatible with `input`/`textbox` unless actual/expected tag matches or role is explicit textbox
  if ((er === "div" || er === "p" || ar === "div" || ar === "p") && er !== ar) {
    const strictInputRoles = new Set(["input", "textbox", "searchbox", "combobox", "textarea"]);
    if (strictInputRoles.has(er) && (ar === "div" || ar === "p")) {
      return Boolean(expectedRole && (expectedRole === "textbox" || expectedRole === "div"));
    }
  }
  return groups.slice(0, 1).concat(groups.slice(1)).some((g) => {
    if (g.has("div")) {
      // Only allow generic container tags within text-entry group when not mixing with native non-text tags
      return er !== "div" && er !== "p" && ar !== "div" && ar !== "p" && g.has(er) && g.has(ar);
    }
    return g.has(er) && g.has(ar);
  });
}

export function urlsAreCompatible(expectedHref: string, actualHref: string, baseUrl?: string): boolean {
  const exp = normalizeComparableUrl(expectedHref, baseUrl);
  const act = normalizeComparableUrl(actualHref, baseUrl);
  if (!exp) return true;
  if (!act) return false;
  if (exp === act) return true;
  try {
    const eUrl = new URL(exp);
    const aUrl = new URL(act);
    if (eUrl.origin === aUrl.origin && eUrl.pathname === aUrl.pathname) {
      return true;
    }
  } catch {
    // Fallback string comparison below
  }
  return false;
}

export function validateResolvedElement(
  expected: ExpectedTargetFingerprint,
  actual: ResolvedElementSnapshot,
  options?: {
    checkObsId?: boolean;
    checkUrl?: boolean;
    currentUrl?: string;
    allowFooter?: boolean;
    requireStrongTextMatch?: boolean;
  }
): DomRefValidationResult {
  const mismatchFields: string[] = [];

  if (actual.matchCount === 0) {
    return {
      ok: false,
      reason: "ref_not_found: No DOM element matches this reference.",
      mismatchFields: ["matchCount"],
      score: 0,
    };
  }
  if (actual.matchCount > 1) {
    return {
      ok: false,
      reason: `duplicate_ref_in_dom: Reference resolved to ${actual.matchCount} DOM elements instead of 1.`,
      mismatchFields: ["matchCount"],
      score: 0,
    };
  }
  if (!actual.connected) {
    return {
      ok: false,
      reason: "detached_element: Resolved element is detached from the DOM.",
      mismatchFields: ["connected"],
      score: 0,
    };
  }
  if (!actual.visible) {
    return {
      ok: false,
      reason: `hidden_element: Resolved element is not visible${actual.hiddenReason ? ` (${actual.hiddenReason})` : ""}.`,
      mismatchFields: ["visible"],
      score: 0,
    };
  }
  if (options?.checkUrl && expected.expectedUrl && options.currentUrl) {
    const expUrl = normalizeComparableUrl(expected.expectedUrl);
    const curUrl = normalizeComparableUrl(options.currentUrl);
    if (expUrl && curUrl && expUrl !== curUrl) {
      return {
        ok: false,
        reason: `page_url_changed: Observation URL (${expUrl}) no longer matches active URL (${curUrl}).`,
        mismatchFields: ["url"],
        score: 0,
      };
    }
  }
  if (options?.checkObsId !== false && expected.obsId && actual.obsId !== expected.obsId) {
    return {
      ok: false,
      reason: `stale_observation_id: Expected observation "${expected.obsId}", got "${actual.obsId || "none"}".`,
      mismatchFields: ["obsId"],
      score: 0,
    };
  }
  if (actual.inFooter && !expected.inFooter && !options?.allowFooter) {
    return {
      ok: false,
      reason: "unexpected_footer_element: Reference resolved to an element inside a page footer.",
      mismatchFields: ["inFooter"],
      score: 0,
    };
  }

  let score = 0;
  let weight = 0;

  if (expected.tag) {
    weight += 0.25;
    if (actual.tag.toLowerCase() === expected.tag.toLowerCase()) {
      score += 0.25;
    } else {
      mismatchFields.push("tag");
    }
  }

  if (expected.role || expected.tag) {
    weight += 0.2;
    if (rolesAreCompatible(expected.role || "", actual.role || "", expected.tag, actual.tag)) {
      score += 0.2;
    } else {
      mismatchFields.push("role");
    }
  }

  const expectedNameCandidates = [expected.label, expected.text].filter(
    (s): s is string => Boolean(s && normalizeMatchText(s).length > 0)
  );
  const actualNameCandidates = [actual.label, actual.text, actual.placeholder || ""].filter(
    (s): s is string => Boolean(s && normalizeMatchText(s).length > 0)
  );

  if (expectedNameCandidates.length > 0) {
    weight += 0.35;
    let bestSim = 0;
    for (const eStr of expectedNameCandidates) {
      for (const aStr of actualNameCandidates) {
        bestSim = Math.max(bestSim, textSimilarityScore(eStr, aStr));
      }
    }
    const minSim = options?.requireStrongTextMatch ? 0.72 : 0.55;
    if (bestSim >= minSim) {
      score += 0.35 * bestSim;
    } else {
      mismatchFields.push("accessible_name_or_text");
    }
  }

  if (expected.href && normalizeComparableUrl(expected.href, options?.currentUrl)) {
    weight += 0.25;
    if (urlsAreCompatible(expected.href, actual.href || "", options?.currentUrl)) {
      score += 0.25;
    } else {
      mismatchFields.push("href");
    }
  }

  if (expected.name) {
    weight += 0.15;
    if ((actual.name || "").toLowerCase() === expected.name.toLowerCase()) {
      score += 0.15;
    } else {
      mismatchFields.push("name");
    }
  }

  if (mismatchFields.length > 0) {
    return {
      ok: false,
      reason: `target_mismatch: Mismatched field(s) [${mismatchFields.join(", ")}] (expected tag="${expected.tag || "*"}", role="${expected.role || "*"}", label="${expected.label || ""}", text="${expected.text || ""}"; got tag="${actual.tag}", role="${actual.role}", label="${actual.label}", text="${actual.text}").`,
      mismatchFields,
      score: weight > 0 ? Number((score / weight).toFixed(3)) : 0,
    };
  }

  return {
    ok: true,
    reason: "validated",
    mismatchFields: [],
    score: weight > 0 ? Number((score / weight).toFixed(3)) : 1,
  };
}

export interface FallbackCandidate {
  ref: string;
  tag: string;
  role: string;
  type?: string;
  label: string;
  text: string;
  href?: string;
  name?: string;
  placeholder?: string;
  id?: string;
  dataTestId?: string;
  disabled?: boolean;
  inFooter?: boolean;
  editable?: boolean;
  contentEditable?: boolean;
  regionType?: string;
  framePath?: string;
  inShadowDom?: boolean;
}

export interface FallbackMatchResult {
  candidate: FallbackCandidate;
  method: "fallback_href" | "fallback_role_name" | "fallback_text" | "fallback_attrs";
  score: number;
  ambiguous: boolean;
}

/**
 * Pure ranking function that safely re-locates an intended interactive element
 * inside a refreshed observation without ever guessing an unrelated target.
 */
export function selectSafeFallbackCandidate(
  expected: ExpectedTargetFingerprint,
  candidates: FallbackCandidate[],
  options?: { baseUrl?: string; allowFooter?: boolean }
): FallbackMatchResult | null {
  const hasIdentifyingHint = Boolean(
    (expected.href && normalizeComparableUrl(expected.href, options?.baseUrl)) ||
      (expected.label && normalizeMatchText(expected.label)) ||
      (expected.text && normalizeMatchText(expected.text)) ||
      (expected.name && expected.name.trim()) ||
      (expected.placeholder && normalizeMatchText(expected.placeholder)) ||
      (expected.id && expected.id.trim()) ||
      (expected.dataTestId && expected.dataTestId.trim())
  );
  if (!hasIdentifyingHint) return null;

  const scored: Array<{
    candidate: FallbackCandidate;
    score: number;
    method: FallbackMatchResult["method"];
  }> = [];

  for (const cand of candidates) {
    if (cand.inFooter && !expected.inFooter && !options?.allowFooter) continue;
    if (cand.disabled) continue;

    // Hard tag/role compatibility gate when expected specifies them
    if (expected.tag && cand.tag.toLowerCase() !== expected.tag.toLowerCase()) {
      // Allow <button> <-> [role="button"] only if roles are compatible
      if (!rolesAreCompatible(expected.role || "", cand.role || "", expected.tag, cand.tag)) {
        continue;
      }
    } else if (
      expected.role &&
      !rolesAreCompatible(expected.role, cand.role, expected.tag, cand.tag)
    ) {
      continue;
    }

    let score = 0;
    let method: FallbackMatchResult["method"] | null = null;

    // 1. Exact href match is strongest for navigation/search result links
    if (expected.href && cand.href && urlsAreCompatible(expected.href, cand.href, options?.baseUrl)) {
      score += 0.55;
      method = "fallback_href";
    } else if (expected.href && cand.href && normalizeComparableUrl(expected.href, options?.baseUrl)) {
      // Conflicting explicit hrefs should never match as a fallback
      continue;
    }

    // 2. Stable attributes (id, data-testid, name, placeholder)
    let attrHits = 0;
    if (expected.id && cand.id && expected.id === cand.id) {
      score += 0.45;
      attrHits++;
    }
    if (expected.dataTestId && cand.dataTestId && expected.dataTestId === cand.dataTestId) {
      score += 0.45;
      attrHits++;
    }
    if (expected.name && cand.name && expected.name.toLowerCase() === cand.name.toLowerCase()) {
      score += 0.35;
      attrHits++;
    }
    if (
      expected.placeholder &&
      cand.placeholder &&
      textSimilarityScore(expected.placeholder, cand.placeholder) >= 0.8
    ) {
      score += 0.3;
      attrHits++;
    }
    if (!method && attrHits > 0) {
      method = "fallback_attrs";
    }

    // 3. Accessible role + label / text match
    const expLabels = [expected.label, expected.text].filter(
      (s): s is string => Boolean(s && normalizeMatchText(s))
    );
    const candLabels = [cand.label, cand.text].filter(
      (s): s is string => Boolean(s && normalizeMatchText(s))
    );
    let bestSim = 0;
    let matchedLabel = false;
    for (const eStr of expLabels) {
      for (const cStr of candLabels) {
        const sim = textSimilarityScore(eStr, cStr);
        if (sim > bestSim) {
          bestSim = sim;
          matchedLabel = Boolean(expected.label && eStr === expected.label);
        }
      }
    }
    if (bestSim >= 0.72) {
      score += 0.45 * bestSim;
      if (!method) {
        method =
          matchedLabel || expected.role ? "fallback_role_name" : "fallback_text";
      }
    } else if (expLabels.length > 0 && !method) {
      // Do not fall back on role/tag alone when text/label doesn't match
      continue;
    }

    if (expected.tag && cand.tag.toLowerCase() === expected.tag.toLowerCase()) {
      score += 0.1;
    }
    if (expected.role && cand.role.toLowerCase() === expected.role.toLowerCase()) {
      score += 0.1;
    }

    if (method && score >= 0.55) {
      scored.push({ candidate: cand, score, method });
    }
  }

  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);

  const top = scored[0];
  const second = scored[1];
  // If two distinct elements tie closely and have different hrefs or names/text, refuse to guess!
  const ambiguous = Boolean(
    second &&
      top.score - second.score < 0.08 &&
      (normalizeComparableUrl(top.candidate.href, options?.baseUrl) !==
        normalizeComparableUrl(second.candidate.href, options?.baseUrl) ||
        normalizeMatchText(top.candidate.text || top.candidate.label) !==
          normalizeMatchText(second.candidate.text || second.candidate.label))
  );

  if (ambiguous) {
    return {
      candidate: top.candidate,
      method: top.method,
      score: top.score,
      ambiguous: true,
    };
  }

  return {
    candidate: top.candidate,
    method: top.method,
    score: top.score,
    ambiguous: false,
  };
}
