import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./chromiumRuntime.ts";

const GOOGLE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
}

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string | null;
}

let cachedConfig: FirebaseAppletConfig | null = null;
let cachedCerts: { certs: Record<string, string>; expiresAtMs: number } | null = null;

export function getFirebaseProjectConfig(): FirebaseAppletConfig {
  if (cachedConfig) return cachedConfig;
  const configPath = path.resolve(PROJECT_ROOT, "firebase-applet-config.json");
  if (!fs.existsSync(configPath)) {
    throw new Error("firebase-applet-config.json is missing on the server.");
  }
  const raw = JSON.parse(fs.readFileSync(configPath, "utf-8")) as Partial<FirebaseAppletConfig>;
  if (!raw.projectId || typeof raw.projectId !== "string") {
    throw new Error("firebase-applet-config.json is missing a valid projectId.");
  }
  cachedConfig = {
    projectId: raw.projectId.trim(),
    firestoreDatabaseId:
      typeof raw.firestoreDatabaseId === "string" ? raw.firestoreDatabaseId.trim() : undefined,
  };
  return cachedConfig;
}

function base64UrlToBuffer(segment: string): Buffer {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + "=".repeat(padLen), "base64");
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 3600;
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match) return 3600;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 60 ? Math.min(parsed, 86400) : 3600;
}

async function fetchGooglePublicCerts(forceRefresh = false): Promise<Record<string, string>> {
  if (!forceRefresh && cachedCerts && cachedCerts.expiresAtMs > Date.now()) {
    return cachedCerts.certs;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const resp = await fetch(GOOGLE_CERTS_URL, {
      method: "GET",
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`Failed to fetch Google signing certificates (HTTP ${resp.status}).`);
    }
    const certs = (await resp.json()) as Record<string, string>;
    if (!certs || typeof certs !== "object" || Object.keys(certs).length === 0) {
      throw new Error("Google signing certificates response was empty.");
    }
    const maxAge = parseMaxAgeSeconds(resp.headers.get("cache-control"));
    cachedCerts = {
      certs,
      expiresAtMs: Date.now() + maxAge * 1000,
    };
    return certs;
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser> {
  if (!idToken || typeof idToken !== "string") {
    throw new Error("Missing Firebase ID token.");
  }
  const parts = idToken.trim().split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed Firebase ID token.");
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header: { alg?: string; kid?: string };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(base64UrlToBuffer(headerB64).toString("utf-8")) as {
      alg?: string;
      kid?: string;
    };
    payload = JSON.parse(base64UrlToBuffer(payloadB64).toString("utf-8")) as Record<
      string,
      unknown
    >;
  } catch {
    throw new Error("Invalid Firebase ID token encoding.");
  }

  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid.trim()) {
    throw new Error("Unsupported Firebase ID token algorithm or missing key ID.");
  }

  let certs = await fetchGooglePublicCerts(false);
  let pemCert = certs[header.kid];
  if (!pemCert) {
    certs = await fetchGooglePublicCerts(true);
    pemCert = certs[header.kid];
  }
  if (!pemCert || typeof pemCert !== "string") {
    throw new Error("Firebase ID token signing key not found.");
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = base64UrlToBuffer(sigB64);
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(signingInput);
  verifier.end();

  const signatureValid = verifier.verify(pemCert, signature);
  if (!signatureValid) {
    throw new Error("Invalid Firebase ID token signature.");
  }

  const { projectId } = getFirebaseProjectConfig();
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;
  const nowSec = Math.floor(Date.now() / 1000);

  if (payload.aud !== projectId) {
    throw new Error("Firebase ID token audience mismatch.");
  }
  if (payload.iss !== expectedIssuer) {
    throw new Error("Firebase ID token issuer mismatch.");
  }

  const exp = typeof payload.exp === "number" ? payload.exp : 0;
  const iat = typeof payload.iat === "number" ? payload.iat : 0;
  const authTime = typeof payload.auth_time === "number" ? payload.auth_time : iat;

  if (exp <= nowSec - 30) {
    throw new Error("Firebase ID token has expired.");
  }
  if (iat <= 0 || iat > nowSec + 30) {
    throw new Error("Firebase ID token issued-at claim is invalid.");
  }
  if (authTime > nowSec + 30) {
    throw new Error("Firebase ID token auth_time claim is invalid.");
  }

  const uid = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!uid || uid.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(uid)) {
    throw new Error("Firebase ID token subject claim is invalid.");
  }

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email) {
    throw new Error("Firebase ID token does not contain an email address.");
  }

  const emailVerified = payload.email_verified === true;
  const displayName =
    typeof payload.name === "string" && payload.name.trim()
      ? payload.name.trim().slice(0, 100)
      : null;

  return {
    uid,
    email,
    emailVerified,
    displayName,
  };
}
