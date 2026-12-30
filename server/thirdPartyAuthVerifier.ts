import crypto from "node:crypto";
import { isGoogleAuthRejectionText } from "./googleOAuth.ts";

export interface ThirdPartyAuthSnapshot {
  url: string;
  hostname: string;
  pathname: string;
  title: string;
  cookieCount: number;
  cookieNamesHash: string;
  hasLoginPrompt: boolean;
  hasGoogleSsoButton: boolean;
  hasPasswordInput: boolean;
  hasCaptchaOrMfa: boolean;
  hasOnboardingOrConsent: boolean;
  hasAccountIndicator: boolean;
  googleRejectionDetected: boolean;
  capturedAt: string;
}

export interface AuthVerificationResult {
  verified: boolean;
  status: "authenticated" | "still_blocked" | "needs_user_action" | "partial";
  evidence: string[];
  reason: string;
}

function safeParseUrl(rawUrl: string): { hostname: string; pathname: string } {
  try {
    const u = new URL(rawUrl);
    return { hostname: u.hostname.toLowerCase(), pathname: u.pathname.toLowerCase() };
  } catch {
    return { hostname: "", pathname: "" };
  }
}

export function hashCookieNames(names: string[]): string {
  const sorted = [...new Set(names.map((n) => String(n || "").trim()).filter(Boolean))].sort();
  return crypto.createHash("sha256").update(sorted.join("\n"), "utf8").digest("hex").slice(0, 24);
}

export function analyzePageTextForAuth(input: {
  url: string;
  title?: string | null;
  visibleText?: string | null;
  authChallengeDetected?: string | null;
}): Pick<
  ThirdPartyAuthSnapshot,
  | "hasLoginPrompt"
  | "hasGoogleSsoButton"
  | "hasPasswordInput"
  | "hasCaptchaOrMfa"
  | "hasOnboardingOrConsent"
  | "hasAccountIndicator"
  | "googleRejectionDetected"
> {
  const { hostname, pathname } = safeParseUrl(input.url);
  const combined = `${input.title || ""}\n${(input.visibleText || "").slice(0, 4000)}`;
  const challenge = String(input.authChallengeDetected || "");

  const isAuthPath =
    hostname === "accounts.google.com" ||
    /\/(login|signin|sign-in|auth|sso|oauth|log-in|session\/new)\b/i.test(pathname);

  const hasGoogleSsoButton =
    /\b(continue with google|sign in with google|log in with google|sign up with google)\b/i.test(
      combined
    );

  const hasPasswordInput = /sign-in form with password/i.test(challenge);

  const hasCaptchaOrMfa =
    /\b(captcha|recaptcha|hcaptcha|turnstile|verify you are human|one-time[- ]?(?:code|password|passcode)|otp|2fa|two-factor|multi-factor|authenticator app|verification code)\b/i.test(
      `${challenge}\n${combined}`
    );

  const hasOnboardingOrConsent =
    /\b(accept (?:terms|privacy|cookies)|complete your profile|finish setting up|choose a username|verify your email|agree and continue|consent screen|permissions? requested)\b/i.test(
      combined
    ) && !/\b(log out|sign out|my account)\b/i.test(combined);

  const hasLoginPrompt =
    isAuthPath ||
    hasPasswordInput ||
    hasGoogleSsoButton ||
    /\b(please sign in|please log in|sign in to continue|log in to continue|create an account to continue)\b/i.test(
      combined
    );

  const hasAccountIndicator =
    /\b(sign out|log out|logout|my account|account settings|profile settings|dashboard|workspace|billing|manage account|signed in as)\b/i.test(
      combined
    ) && !isAuthPath;

  const googleRejectionDetected = isGoogleAuthRejectionText(combined);

  return {
    hasLoginPrompt,
    hasGoogleSsoButton,
    hasPasswordInput,
    hasCaptchaOrMfa,
    hasOnboardingOrConsent,
    hasAccountIndicator,
    googleRejectionDetected,
  };
}

export async function captureThirdPartyAuthSnapshot(
  session: {
    page: {
      url: () => string;
      title: () => Promise<string>;
      evaluate: <T>(fn: () => T) => Promise<T>;
      context: () => {
        cookies: (urls?: string | string[]) => Promise<Array<{ name: string; domain: string }>>;
      };
    };
  },
  observation?: {
    title?: string | null;
    visibleText?: string | null;
    authChallengeDetected?: string | null;
  } | null
): Promise<ThirdPartyAuthSnapshot> {
  const url = session.page.url() || "";
  const { hostname, pathname } = safeParseUrl(url);
  let title = observation?.title || "";
  if (!title) {
    title = await session.page.title().catch(() => "");
  }

  let visibleText = observation?.visibleText || "";
  if (!visibleText) {
    visibleText = await session.page
      .evaluate(() => (document.body ? (document.body.innerText || "").slice(0, 4000) : ""))
      .catch(() => "");
  }

  // Only inspect cookie count and a hash of cookie NAMES — NEVER read or store cookie values.
  let cookieCount = 0;
  let cookieNames: string[] = [];
  try {
    const cookies = await session.page.context().cookies(url ? [url] : undefined);
    cookieCount = cookies.length;
    cookieNames = cookies.map((c) => `${c.domain}:${c.name}`);
  } catch {
    cookieCount = 0;
    cookieNames = [];
  }

  const textSignals = analyzePageTextForAuth({
    url,
    title,
    visibleText,
    authChallengeDetected: observation?.authChallengeDetected,
  });

  return {
    url,
    hostname,
    pathname,
    title,
    cookieCount,
    cookieNamesHash: hashCookieNames(cookieNames),
    ...textSignals,
    capturedAt: new Date().toISOString(),
  };
}

export function verifyThirdPartyAuthTransition(input: {
  before: Pick<
    ThirdPartyAuthSnapshot,
    "url" | "cookieCount" | "cookieNamesHash" | "hasLoginPrompt"
  > | null;
  after: ThirdPartyAuthSnapshot;
  originatingHost?: string | null;
}): AuthVerificationResult {
  const { before, after } = input;
  const evidence: string[] = [];
  const expectedHost = String(input.originatingHost || "").toLowerCase().trim();

  // 1. Hard blocks: still on Google sign-in, Google rejection text, CAPTCHA/MFA, or password form.
  if (after.googleRejectionDetected) {
    return {
      verified: false,
      status: "still_blocked",
      evidence: ["Google still reports browser sign-in rejection text on the current page."],
      reason: "Google is still blocking sign-in on this page. Use your persistent local Edge browser with manual sign-in.",
    };
  }

  if (after.hostname === "accounts.google.com") {
    return {
      verified: false,
      status: "still_blocked",
      evidence: [`Browser is still on accounts.google.com (${after.pathname || "/"}).`],
      reason: "Sign-in has not redirected back to the target website yet. Finish signing in before returning control.",
    };
  }

  if (after.hasCaptchaOrMfa) {
    return {
      verified: false,
      status: "still_blocked",
      evidence: ["CAPTCHA or MFA verification prompt is still visible."],
      reason: "Complete the CAPTCHA or verification code prompt before returning control.",
    };
  }

  if (after.hasPasswordInput) {
    return {
      verified: false,
      status: "still_blocked",
      evidence: ["Visible sign-in password form is still present."],
      reason: "A login form is still visible. Finish authenticating before returning control.",
    };
  }

  // 2. Intermediate onboarding / consent / email verification step
  if (after.hasOnboardingOrConsent) {
    evidence.push("Left Google sign-in flow, but an onboarding, terms, or consent screen is visible.");
    return {
      verified: false,
      status: "needs_user_action",
      evidence,
      reason: "The website requires you to complete onboarding, accept terms, or grant consent before continuing.",
    };
  }

  // 3. Collect positive authenticated evidence (never assume success from URL change alone!)
  const leftGoogle =
    !before ||
    safeParseUrl(before.url).hostname === "accounts.google.com" ||
    after.hostname !== "accounts.google.com";
  if (leftGoogle && before && safeParseUrl(before.url).hostname === "accounts.google.com") {
    evidence.push(`Redirected away from accounts.google.com to ${after.hostname || after.url}.`);
  }

  const hostMatches =
    !expectedHost ||
    after.hostname === expectedHost ||
    after.hostname.endsWith(`.${expectedHost}`) ||
    expectedHost.endsWith(`.${after.hostname}`);
  if (expectedHost && hostMatches) {
    evidence.push(`Returned to target host (${after.hostname}).`);
  }

  const loginPromptCleared = !after.hasLoginPrompt && !after.hasGoogleSsoButton;
  if (before?.hasLoginPrompt && loginPromptCleared) {
    evidence.push("Login prompt and 'Continue with Google' button are no longer visible.");
  }

  if (after.hasAccountIndicator) {
    evidence.push("Authenticated account/session UI indicator detected on the target site.");
  }

  const cookieSetChanged =
    before !== null &&
    (after.cookieNamesHash !== before.cookieNamesHash || after.cookieCount !== before.cookieCount);
  if (cookieSetChanged && before !== null) {
    evidence.push(
      `Session cookie state changed on ${after.hostname} (count ${before.cookieCount} -> ${after.cookieCount}; values never inspected or logged).`
    );
  }

  // Still showing Google SSO button or login prompt on target site
  if (after.hasGoogleSsoButton || after.hasLoginPrompt) {
    return {
      verified: false,
      status: "still_blocked",
      evidence: [
        ...evidence,
        after.hasGoogleSsoButton
          ? '"Continue with Google" sign-in button is still visible.'
          : "Login prompt is still visible on the target website.",
      ],
      reason: "Target website still appears signed out. Complete Google sign-in and verify your account is logged in.",
    };
  }

  // Strong verification requires BOTH target-host consistency AND positive session evidence
  const strongPositiveSignals =
    (after.hasAccountIndicator ? 2 : 0) +
    (cookieSetChanged ? 1 : 0) +
    (before?.hasLoginPrompt && loginPromptCleared ? 1 : 0);

  if (hostMatches && loginPromptCleared && strongPositiveSignals >= 2) {
    return {
      verified: true,
      status: "authenticated",
      evidence,
      reason: "Authenticated session verified on the target website.",
    };
  }

  // Honest partial/uncertain outcome — never fabricate "Google sign-in completed"
  return {
    verified: false,
    status: "partial",
    evidence:
      evidence.length > 0
        ? evidence
        : [`No login challenge detected on ${after.hostname || "current page"}, but positive account indicators were not confirmed.`],
    reason:
      "Left the sign-in screen, but Z-Operator could not conclusively verify an authenticated account session. Confirm visually or re-run sign-in.",
  };
}
