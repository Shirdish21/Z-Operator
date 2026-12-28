import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import * as store from "./store.ts";
import type { PublicUser, UserRecord } from "./types.ts";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface AuthenticatedRequest extends Request {
  user?: PublicUser;
  rawToken?: string;
}

export class AuthError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "AuthError";
    this.statusCode = statusCode;
  }
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    email_verified: Boolean(user.email_verified),
    firebase_uid: user.firebase_uid ?? null,
    created_at: user.created_at,
  };
}

export function hashToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

export function verifyPassword(password: string, salt: string, storedHash: string): boolean {
  try {
    const computed = Buffer.from(hashPassword(password, salt), "hex");
    const expected = Buffer.from(storedHash, "hex");
    if (computed.length !== expected.length) return false;
    return crypto.timingSafeEqual(computed, expected);
  } catch {
    return false;
  }
}

export function validateEmailAddress(email: string): string {
  const trimmed = String(email || "").trim().toLowerCase();
  if (!trimmed || trimmed.length < 5 || trimmed.length > 254) {
    throw new AuthError("Please enter a valid email address.", 400);
  }
  const emailRegex =
    /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
  if (!emailRegex.test(trimmed)) {
    throw new AuthError("Please enter a valid email address.", 400);
  }
  return trimmed;
}

export function validatePasswordStrength(password: string): void {
  if (!password || typeof password !== "string") {
    throw new AuthError("Password is required.", 400);
  }
  if (password.length < 8) {
    throw new AuthError("Password must be at least 8 characters long.", 400);
  }
  if (password.length > 128) {
    throw new AuthError("Password cannot exceed 128 characters.", 400);
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumberOrSymbol = /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(password);
  if (!hasLetter || !hasNumberOrSymbol) {
    throw new AuthError(
      "Password must contain both letters and numbers or symbols.",
      400
    );
  }
}

export function issueSessionToken(userId: string): { token: string; expiresAt: string } {
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  store.saveSessionToken({
    token_hash: tokenHash,
    user_id: userId,
    created_at: now.toISOString(),
    expires_at: expiresAt,
  });
  return { token: rawToken, expiresAt };
}

export function registerUser(input: {
  email: string;
  password: string;
  displayName?: string;
}): { user: PublicUser; token: string; expiresAt: string } {
  const email = validateEmailAddress(input.email);
  validatePasswordStrength(input.password);

  const existing = store.getUserByEmail(email);
  if (existing) {
    throw new AuthError("An account with that email already exists.", 409);
  }

  const salt = crypto.randomBytes(16).toString("hex");
  const nowIso = store.utcNowIso();
  const user: UserRecord = {
    id: crypto.randomUUID(),
    email,
    display_name: (input.displayName || email.split("@")[0] || "Operator").trim().slice(0, 60),
    password_salt: salt,
    password_hash: hashPassword(input.password, salt),
    email_verified: false,
    created_at: nowIso,
    updated_at: nowIso,
  };

  store.saveUser(user);
  const { token, expiresAt } = issueSessionToken(user.id);
  return { user: toPublicUser(user), token, expiresAt };
}

export function loginUser(input: {
  email: string;
  password: string;
}): { user: PublicUser; token: string; expiresAt: string } {
  const email = validateEmailAddress(input.email);
  if (!input.password) {
    throw new AuthError("Password is required.", 400);
  }

  const user = store.getUserByEmail(email);
  if (!user || !verifyPassword(input.password, user.password_salt, user.password_hash)) {
    throw new AuthError("Invalid email or password.", 401);
  }

  const { token, expiresAt } = issueSessionToken(user.id);
  return { user: toPublicUser(user), token, expiresAt };
}

export function logoutToken(rawToken: string | undefined): void {
  if (!rawToken) return;
  store.deleteSessionToken(hashToken(rawToken));
}

export function resolveUserFromToken(rawToken: string | undefined): PublicUser | null {
  if (!rawToken || !rawToken.trim()) return null;
  const rec = store.getSessionToken(hashToken(rawToken.trim()));
  if (!rec) return null;
  const user = store.getUserById(rec.user_id);
  return user ? toPublicUser(user) : null;
}

export function authenticateVerifiedFirebaseUser(input: {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName?: string | null;
}): {
  user: PublicUser;
  token: string;
  expiresAt: string;
  firebase_uid: string;
  migrated_existing_user: boolean;
} {
  if (!input.emailVerified) {
    throw new AuthError(
      "A verified email address is required to link or sign in with Google.",
      403
    );
  }
  const email = validateEmailAddress(input.email);
  const existing = store.getUserByEmail(email);
  let user: UserRecord;
  let migratedExisting = false;

  if (existing) {
    migratedExisting = true;
    user = existing;
    if (!existing.email_verified) {
      store.markEmailVerified(existing.id);
    }
    if (existing.firebase_uid !== input.uid) {
      store.setUserFirebaseUid(existing.id, input.uid);
    }
    user = store.getUserById(existing.id) || {
      ...existing,
      email_verified: true,
      firebase_uid: input.uid,
    };
  } else {
    const salt = crypto.randomBytes(16).toString("hex");
    const randomPassword = crypto.randomBytes(32).toString("hex");
    const nowIso = store.utcNowIso();
    user = {
      id: crypto.randomUUID(),
      email,
      display_name: (input.displayName || email.split("@")[0] || "Operator")
        .trim()
        .slice(0, 60),
      password_salt: salt,
      password_hash: hashPassword(randomPassword, salt),
      email_verified: true,
      firebase_uid: input.uid,
      created_at: nowIso,
      updated_at: nowIso,
    };
    store.saveUser(user);
  }

  const { token, expiresAt } = issueSessionToken(user.id);
  return {
    user: toPublicUser(user),
    token,
    expiresAt,
    firebase_uid: input.uid,
    migrated_existing_user: migratedExisting,
  };
}

export function extractBearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (!header || typeof header !== "string") return undefined;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : undefined;
}

export function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  const rawToken = extractBearerToken(req);
  const user = resolveUserFromToken(rawToken);
  if (!user) {
    res.status(401).json({ detail: "Authentication required." });
    return;
  }
  req.user = user;
  req.rawToken = rawToken;
  next();
}

// Password Reset Flow
export function requestPasswordReset(emailInput: string): {
  ok: boolean;
  message: string;
  resetCode?: string;
  resetToken?: string;
} {
  const email = validateEmailAddress(emailInput);
  const user = store.getUserByEmail(email);
  if (!user) {
    // Return generic message for privacy, but valid structure
    return {
      ok: true,
      message: "If an account exists with that email, password reset instructions have been issued.",
    };
  }

  const resetCode = String(Math.floor(100000 + Math.random() * 900000));
  const rawResetToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(rawResetToken);
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString();

  store.savePasswordReset({
    id: crypto.randomUUID(),
    user_id: user.id,
    token_hash: tokenHash,
    reset_code: resetCode,
    expires_at: expiresAt,
    used: false,
    created_at: store.utcNowIso(),
  });

  return {
    ok: true,
    message: "Password reset code generated. Use this code or token to choose a new password.",
    resetCode,
    resetToken: rawResetToken,
  };
}

export function resetPasswordWithCode(input: {
  email: string;
  codeOrToken: string;
  newPassword: string;
}): { ok: boolean; message: string } {
  const email = validateEmailAddress(input.email);
  const codeOrToken = String(input.codeOrToken || "").trim();
  if (!codeOrToken) {
    throw new AuthError("Reset code or token is required.", 400);
  }
  validatePasswordStrength(input.newPassword);

  const user = store.getUserByEmail(email);
  if (!user) {
    throw new AuthError("Invalid or expired reset code.", 400);
  }

  const tokenHash = hashToken(codeOrToken);
  const resetRec =
    store.findValidPasswordReset(user.id, codeOrToken) ||
    store.findValidPasswordReset(user.id, tokenHash);

  if (!resetRec) {
    throw new AuthError("Invalid or expired reset code.", 400);
  }

  const newSalt = crypto.randomBytes(16).toString("hex");
  const newHash = hashPassword(input.newPassword, newSalt);

  store.updateUserPassword(user.id, newSalt, newHash);
  store.markPasswordResetUsed(resetRec.id);
  store.deleteAllUserSessions(user.id);

  return {
    ok: true,
    message: "Password successfully updated. Please sign in with your new password.",
  };
}

// Email Verification Flow
export function requestEmailVerification(userId: string): {
  ok: boolean;
  message: string;
  verificationCode: string;
  verificationToken: string;
} {
  const user = store.getUserById(userId);
  if (!user) {
    throw new AuthError("User not found.", 404);
  }
  if (user.email_verified) {
    return {
      ok: true,
      message: "Email address is already verified.",
      verificationCode: "000000",
      verificationToken: "already_verified",
    };
  }

  const verificationCode = String(Math.floor(100000 + Math.random() * 900000));
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS).toISOString();

  store.saveEmailVerification({
    id: crypto.randomUUID(),
    user_id: user.id,
    token_hash: tokenHash,
    verification_code: verificationCode,
    expires_at: expiresAt,
    verified: false,
    created_at: store.utcNowIso(),
  });

  return {
    ok: true,
    message: "Verification code generated.",
    verificationCode,
    verificationToken: rawToken,
  };
}

export function confirmEmailVerification(
  userId: string,
  codeOrToken: string
): { ok: boolean; message: string; user: PublicUser } {
  const trimmed = String(codeOrToken || "").trim();
  if (!trimmed) {
    throw new AuthError("Verification code is required.", 400);
  }
  const user = store.getUserById(userId);
  if (!user) {
    throw new AuthError("User not found.", 404);
  }
  if (user.email_verified) {
    return {
      ok: true,
      message: "Email is already verified.",
      user: toPublicUser(user),
    };
  }

  const tokenHash = hashToken(trimmed);
  const verifRec =
    store.findValidEmailVerification(userId, trimmed) ||
    store.findValidEmailVerification(userId, tokenHash);

  if (!verifRec) {
    throw new AuthError("Invalid or expired verification code.", 400);
  }

  store.markEmailVerificationUsed(verifRec.id);
  store.markEmailVerified(userId);

  const updatedUser = store.getUserById(userId);
  return {
    ok: true,
    message: "Email address successfully verified.",
    user: toPublicUser(updatedUser || user),
  };
}

// User Profile & Password Change
export function updateProfile(
  userId: string,
  displayName: string
): { ok: boolean; user: PublicUser } {
  const trimmed = String(displayName || "").trim().slice(0, 60);
  if (!trimmed) {
    throw new AuthError("Display name cannot be empty.", 400);
  }
  const updated = store.updateUserProfile(userId, trimmed);
  if (!updated) {
    throw new AuthError("User not found.", 404);
  }
  return { ok: true, user: toPublicUser(updated) };
}

export function changeUserPassword(
  userId: string,
  currentPassword: string,
  newPassword: string
): { ok: boolean; message: string } {
  const user = store.getUserById(userId);
  if (!user) {
    throw new AuthError("User not found.", 404);
  }
  if (!verifyPassword(currentPassword, user.password_salt, user.password_hash)) {
    throw new AuthError("Current password is incorrect.", 400);
  }
  validatePasswordStrength(newPassword);

  const newSalt = crypto.randomBytes(16).toString("hex");
  const newHash = hashPassword(newPassword, newSalt);
  store.updateUserPassword(userId, newSalt, newHash);

  return { ok: true, message: "Password successfully changed." };
}
