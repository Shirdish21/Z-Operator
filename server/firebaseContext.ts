import type { AuthenticatedRequest } from "./auth.ts";
import { verifyFirebaseIdToken } from "./firebaseAuth.ts";
import * as store from "./store.ts";

export interface CachedFirebaseAuth {
  idToken: string;
  firebaseUid: string;
  email: string;
  expiresAtMs: number;
}

export class FirebaseContextError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 401) {
    super(message);
    this.name = "FirebaseContextError";
    this.statusCode = statusCode;
  }
}

// In-memory short-lived token registry keyed by SQLite owner_id.
// Tokens are never persisted to disk or SQLite.
const activeFirebaseTokens = new Map<string, CachedFirebaseAuth>();

function extractJwtExpirationMs(idToken: string): number {
  try {
    const parts = idToken.trim().split(".");
    if (parts.length !== 3) return Date.now() + 30 * 60 * 1000;
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const json = Buffer.from(padded + "=".repeat(padLen), "base64").toString("utf-8");
    const payload = JSON.parse(json) as { exp?: number };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    // Fallback to conservative 30-minute window
  }
  return Date.now() + 30 * 60 * 1000;
}

export function rememberUserFirebaseToken(
  userId: string,
  firebaseUid: string,
  email: string,
  idToken: string
): CachedFirebaseAuth {
  const entry: CachedFirebaseAuth = {
    idToken: idToken.trim(),
    firebaseUid,
    email: email.toLowerCase(),
    expiresAtMs: extractJwtExpirationMs(idToken),
  };
  activeFirebaseTokens.set(userId, entry);
  return entry;
}

export function getValidUserFirebaseToken(userId: string): CachedFirebaseAuth | null {
  const entry = activeFirebaseTokens.get(userId);
  if (!entry) return null;
  if (entry.expiresAtMs <= Date.now() + 30_000) {
    activeFirebaseTokens.delete(userId);
    return null;
  }
  return entry;
}

export function clearUserFirebaseToken(userId: string): void {
  activeFirebaseTokens.delete(userId);
}

export function extractFirebaseTokenHeader(req: AuthenticatedRequest): string | null {
  const rawHeader = req.headers["x-firebase-id-token"];
  const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function resolveFirebaseAuthForRequest(
  req: AuthenticatedRequest,
  options?: { allowCachedFallback?: boolean }
): Promise<CachedFirebaseAuth | null> {
  const user = req.user;
  if (!user) return null;

  const headerToken = extractFirebaseTokenHeader(req);
  if (headerToken) {
    let verified;
    try {
      verified = await verifyFirebaseIdToken(headerToken);
    } catch (err) {
      throw new FirebaseContextError(
        err instanceof Error ? err.message : "Invalid Firebase authentication token.",
        401
      );
    }

    if (!verified.emailVerified || verified.email.toLowerCase() !== user.email.toLowerCase()) {
      throw new FirebaseContextError(
        "Firebase account does not match the signed-in Z-Operator user.",
        403
      );
    }

    if (user.firebase_uid !== verified.uid) {
      store.setUserFirebaseUid(user.id, verified.uid);
      user.firebase_uid = verified.uid;
    }

    return rememberUserFirebaseToken(user.id, verified.uid, verified.email, headerToken);
  }

  if (options?.allowCachedFallback !== false) {
    return getValidUserFirebaseToken(user.id);
  }
  return null;
}
