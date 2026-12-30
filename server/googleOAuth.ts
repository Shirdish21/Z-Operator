import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./paths.ts";
import { getRuntimeConfig, isLoopbackUrl } from "./runtimeConfig.ts";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const GOOGLE_USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v3/userinfo";
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 200;

export const ALLOWED_GOOGLE_SCOPES = new Set([
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/documents.readonly",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
  "https://www.googleapis.com/auth/presentations.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/forms.body.readonly",
  "https://www.googleapis.com/auth/tasks.readonly",
  "https://www.googleapis.com/auth/youtube.readonly",
]);

export const MANUAL_GOOGLE_ALLOWLIST_HOSTS = new Set([
  "accounts.google.com",
  "myaccount.google.com",
  "www.youtube.com",
  "youtube.com",
  "mail.google.com",
  "drive.google.com",
  "docs.google.com",
  "sheets.google.com",
  "slides.google.com",
  "calendar.google.com",
  "keep.google.com",
  "meet.google.com",
]);

export interface GoogleWorkspaceServiceMeta {
  id: "gmail" | "drive" | "docs" | "sheets" | "calendar";
  name: string;
  description: string;
  default_scopes: string[];
  optional_scopes: string[];
  scope_labels: Record<string, string>;
}

export const GOOGLE_WORKSPACE_SERVICES_META: GoogleWorkspaceServiceMeta[] = [
  {
    id: "gmail",
    name: "Gmail",
    description: "Search emails and read message subjects, senders, dates, and body text.",
    default_scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    optional_scopes: [],
    scope_labels: {
      "https://www.googleapis.com/auth/gmail.readonly": "Read emails & search inbox",
    },
  },
  {
    id: "drive",
    name: "Google Drive",
    description: "Search files, inspect metadata, and read supported documents.",
    default_scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    optional_scopes: ["https://www.googleapis.com/auth/drive.file"],
    scope_labels: {
      "https://www.googleapis.com/auth/drive.readonly": "Read & search Drive files",
      "https://www.googleapis.com/auth/drive.file": "Access files created by Z-Operator (approval required)",
    },
  },
  {
    id: "docs",
    name: "Google Docs",
    description: "Read Google Docs document titles and structured text content.",
    default_scopes: ["https://www.googleapis.com/auth/documents.readonly"],
    optional_scopes: [],
    scope_labels: {
      "https://www.googleapis.com/auth/documents.readonly": "Read Google Docs content",
    },
  },
  {
    id: "sheets",
    name: "Google Sheets",
    description: "Read spreadsheet metadata, worksheet names, and cell values.",
    default_scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    optional_scopes: [],
    scope_labels: {
      "https://www.googleapis.com/auth/spreadsheets.readonly": "Read spreadsheets & values",
    },
  },
  {
    id: "calendar",
    name: "Google Calendar",
    description: "List and search upcoming or date-bounded calendar events.",
    default_scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    optional_scopes: [],
    scope_labels: {
      "https://www.googleapis.com/auth/calendar.readonly": "Read calendar events",
    },
  },
];

export type GoogleConnectionState =
  | "connected"
  | "expired"
  | "revoked"
  | "insufficient_permissions"
  | "disconnected"
  | "config_missing";

export interface PublicGoogleServiceStatus {
  id: GoogleWorkspaceServiceMeta["id"];
  name: string;
  description: string;
  default_scopes: string[];
  optional_scopes: string[];
  granted_scopes: string[];
  missing_scopes: string[];
  connected: boolean;
  scope_labels: Record<string, string>;
}

export interface StoredGoogleTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAtMs: number;
  scope: string;
  email: string | null;
  updatedAt: string;
}

export interface PublicGoogleOAuthStatus {
  configured: boolean;
  encryption_key_configured: boolean;
  oauth_config_error: string | null;
  connection_state: GoogleConnectionState;
  execution_mode: "cloud" | "local";
  system_browser_oauth_supported: boolean;
  connected: boolean;
  email: string | null;
  scopes: string[];
  expires_at: string | null;
  expired: boolean;
  has_refresh_token: boolean;
  redirect_uri: string | null;
  services: PublicGoogleServiceStatus[];
  note: string | null;
}

interface PendingOAuthState {
  ownerId: string;
  sessionBindingHash: string | null;
  codeVerifier: string;
  redirectUri: string;
  scopes: string[];
  expiresAtMs: number;
}

const pendingStates = new Map<string, PendingOAuthState>();

export function redactGoogleSecrets(input: unknown): string {
  let msg = input instanceof Error ? input.message : String(input ?? "");
  msg = msg.replace(/ya29\.[A-Za-z0-9._-]+/g, "[REDACTED_ACCESS_TOKEN]");
  msg = msg.replace(/1\/\/[A-Za-z0-9._-]+/g, "[REDACTED_REFRESH_TOKEN]");
  msg = msg.replace(/GOCSPX-[A-Za-z0-9._-]+/g, "[REDACTED_CLIENT_SECRET]");
  msg = msg.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  msg = msg.replace(/([?&](?:code|access_token|refresh_token|client_secret|id_token)=)[^&\s]+/gi, "$1[REDACTED]");
  return msg;
}

function getTokenStoreDir(): string {
  const custom = (process.env.ZOP_OAUTH_TOKEN_DIR || "").trim();
  const resolved = custom ? path.resolve(custom) : path.resolve(PROJECT_ROOT, "data", "google_oauth");
  return resolved;
}

export function isEncryptionKeyConfigured(): boolean {
  return Boolean((process.env.ZOP_OAUTH_ENCRYPTION_KEY || "").trim());
}

function getEncryptionKey(): Buffer {
  const envSecret = (process.env.ZOP_OAUTH_ENCRYPTION_KEY || "").trim();
  if (!envSecret) {
    throw new Error(
      "ZOP_OAUTH_ENCRYPTION_KEY is not configured. Set a strong random secret in your local .env file before storing Google OAuth tokens (plaintext key file fallback is disabled)."
    );
  }
  return crypto.createHash("sha256").update(envSecret, "utf8").digest();
}

function encryptJson(value: unknown, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  });
}

function decryptJson<T>(payload: string, key: Buffer): T {
  const parsed = JSON.parse(payload) as { v: number; iv: string; tag: string; data: string };
  if (parsed.v !== 1 || !parsed.iv || !parsed.tag || !parsed.data) {
    throw new Error("Invalid encrypted token envelope.");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(parsed.iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(parsed.data, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString("utf8")) as T;
}

export class EncryptedGoogleTokenStore {
  private key: Buffer | null = null;
  private dirOverride?: string;

  constructor(options?: { key?: Buffer; dir?: string }) {
    if (options?.key && options.key.length !== 32) {
      throw new Error("EncryptedGoogleTokenStore key must be exactly 32 bytes.");
    }
    this.key = options?.key ?? null;
    this.dirOverride = options?.dir;
  }

  hasKey(): boolean {
    return Boolean(this.key) || isEncryptionKeyConfigured();
  }

  private getKey(): Buffer {
    return this.key ?? getEncryptionKey();
  }

  private getDir(): string {
    return path.resolve(this.dirOverride ?? getTokenStoreDir());
  }

  private getFile(ownerId: string): string {
    const dir = this.getDir();
    const digest = crypto.createHash("sha256").update(String(ownerId || ""), "utf8").digest("hex").slice(0, 32);
    const candidate = path.resolve(dir, `owner_${digest}.enc`);
    if (!candidate.startsWith(dir + path.sep)) {
      throw new Error("Resolved token file escapes token directory.");
    }
    return candidate;
  }

  save(ownerId: string, tokens: StoredGoogleTokens): void {
    const key = this.getKey();
    const file = this.getFile(ownerId);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpName = `${path.basename(file)}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    const tmpFile = path.resolve(dir, tmpName);
    if (!tmpFile.startsWith(path.resolve(dir) + path.sep)) {
      throw new Error("Resolved temp token file escapes token directory.");
    }
    const payload = encryptJson(tokens, key);
    let fd: number | null = null;
    try {
      fd = fs.openSync(tmpFile, "w", 0o600);
      fs.writeFileSync(fd, payload, { encoding: "utf8" });
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmpFile, file);
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // Windows NTFS ignores POSIX chmod; directory ACLs apply
      }
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
      throw new Error(`Failed to persist encrypted Google OAuth token: ${redactGoogleSecrets(err)}`);
    }
  }

  load(ownerId: string): StoredGoogleTokens | null {
    const file = this.getFile(ownerId);
    if (!fs.existsSync(file)) return null;
    const key = this.getKey();
    try {
      const raw = fs.readFileSync(file, "utf8");
      return decryptJson<StoredGoogleTokens>(raw, key);
    } catch {
      return null;
    }
  }

  delete(ownerId: string): void {
    const file = this.getFile(ownerId);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  }
}

export const defaultTokenStore = new EncryptedGoogleTokenStore();

export function buildPkcePair(): { codeVerifier: string; codeChallenge: string; method: "S256" } {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return { codeVerifier, codeChallenge, method: "S256" };
}

export function sanitizeRequestedScopes(rawScopes?: string[]): string[] {
  const base = ["openid", "email", "profile"];
  const picked = Array.isArray(rawScopes) ? rawScopes : [];
  const merged = new Set<string>(base);
  for (const s of picked) {
    const clean = String(s || "").trim();
    if (ALLOWED_GOOGLE_SCOPES.has(clean)) {
      merged.add(clean);
    }
  }
  return Array.from(merged);
}

export function validateOAuthRedirectUri(redirectUri: string): boolean {
  try {
    const parsed = new URL(redirectUri);
    if (
      parsed.pathname !== "/api/google-oauth/callback" &&
      parsed.pathname !== "/api/google-oauth/callback/"
    ) {
      return false;
    }
    return isLoopbackUrl(redirectUri);
  } catch {
    return false;
  }
}

export function getGoogleOAuthClientConfig(): {
  clientId: string | null;
  clientSecret: string | null;
  redirectUri: string;
  configured: boolean;
} {
  const cfg = getRuntimeConfig();
  const clientId = (process.env.GOOGLE_OAUTH_CLIENT_ID || "").trim() || null;
  const clientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET || "").trim() || null;
  const defaultRedirect = `http://127.0.0.1:${cfg.port}/api/google-oauth/callback`;
  const envRedirect = (process.env.GOOGLE_OAUTH_REDIRECT_URI || "").trim();
  const redirectUri = envRedirect && validateOAuthRedirectUri(envRedirect) ? envRedirect : defaultRedirect;
  return {
    clientId,
    clientSecret,
    redirectUri,
    configured: Boolean(clientId),
  };
}

function pruneExpiredStates(): void {
  const now = Date.now();
  for (const [k, v] of pendingStates.entries()) {
    if (v.expiresAtMs <= now) pendingStates.delete(k);
  }
  while (pendingStates.size > MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (!oldest) break;
    pendingStates.delete(oldest);
  }
}

export function hashSessionBinding(bindingValue: string | null | undefined): string | null {
  const clean = String(bindingValue || "").trim();
  if (!clean) return null;
  return crypto.createHash("sha256").update(clean, "utf8").digest("hex");
}

export function createSystemBrowserOAuthRequest(options: {
  ownerId: string;
  scopes?: string[];
  redirectUriOverride?: string;
  sessionBindingHash?: string | null;
  skipEncryptionKeyCheck?: boolean;
}): {
  authorizationUrl: string;
  state: string;
  redirectUri: string;
  scopes: string[];
  expiresAt: string;
} {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode !== "local") {
    throw new Error(
      "System-browser loopback Google OAuth is designed for LOCAL Windows mode. In Google AI Studio cloud mode, use the built-in client-side Google sign-in instead."
    );
  }
  const clientCfg = getGoogleOAuthClientConfig();
  if (!clientCfg.clientId) {
    throw new Error(
      "GOOGLE_OAUTH_CLIENT_ID is not configured. Create a Google OAuth Desktop Client ID in Google Cloud Console and add it to your local .env file."
    );
  }
  if (!options.skipEncryptionKeyCheck && !isEncryptionKeyConfigured()) {
    throw new Error(
      "ZOP_OAUTH_ENCRYPTION_KEY is not configured. Set a strong random secret in your local .env file before starting Google Workspace OAuth."
    );
  }
  const redirectUri = options.redirectUriOverride || clientCfg.redirectUri;
  if (!validateOAuthRedirectUri(redirectUri)) {
    throw new Error("Invalid OAuth redirect URI: must be a loopback URL ending in /api/google-oauth/callback.");
  }

  pruneExpiredStates();
  const scopes = sanitizeRequestedScopes(options.scopes);
  const state = crypto.randomBytes(24).toString("base64url");
  const { codeVerifier, codeChallenge, method } = buildPkcePair();
  const expiresAtMs = Date.now() + STATE_TTL_MS;

  pendingStates.set(state, {
    ownerId: options.ownerId,
    sessionBindingHash: options.sessionBindingHash ?? null,
    codeVerifier,
    redirectUri,
    scopes,
    expiresAtMs,
  });

  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set("client_id", clientCfg.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", method);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");

  return {
    authorizationUrl: url.toString(),
    state,
    redirectUri,
    scopes,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function consumeAndValidateOAuthState(
  incomingState: string,
  options?: { expectedOwnerId?: string; expectedSessionBindingHash?: string | null }
): PendingOAuthState {
  pruneExpiredStates();
  const trimmed = String(incomingState || "").trim();
  if (!trimmed) {
    throw new Error("Missing OAuth state parameter.");
  }
  const incomingBuf = Buffer.from(trimmed, "utf8");
  for (const [key, record] of pendingStates.entries()) {
    const keyBuf = Buffer.from(key, "utf8");
    if (keyBuf.length === incomingBuf.length && crypto.timingSafeEqual(keyBuf, incomingBuf)) {
      pendingStates.delete(key);
      if (record.expiresAtMs <= Date.now()) {
        throw new Error("OAuth state expired. Please start sign-in again.");
      }
      if (options?.expectedOwnerId && record.ownerId !== options.expectedOwnerId) {
        throw new Error("OAuth state does not belong to the authenticated user.");
      }
      if (record.sessionBindingHash && options?.expectedSessionBindingHash !== undefined) {
        const expectedBuf = Buffer.from(record.sessionBindingHash, "utf8");
        const providedBuf = Buffer.from(String(options.expectedSessionBindingHash || ""), "utf8");
        if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
          throw new Error("OAuth state session binding mismatch. Restart authorization from Z-Operator.");
        }
      }
      return record;
    }
  }
  throw new Error("Invalid or already-used OAuth state parameter.");
}

export function openUrlInSystemBrowser(rawUrl: string): { launched: boolean; reason?: string } {
  const cfg = getRuntimeConfig();
  if (cfg.executionMode !== "local") {
    return { launched: false, reason: "System browser launch is only available in LOCAL mode." };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { launched: false, reason: "Invalid URL." };
  }
  if (parsed.protocol !== "https:") {
    return { launched: false, reason: "Only HTTPS URLs may be launched in the system browser." };
  }
  if (!MANUAL_GOOGLE_ALLOWLIST_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { launched: false, reason: `Host ${parsed.hostname} is not in the Google allowlist.` };
  }

  try {
    if (process.platform === "win32") {
      spawn("rundll32.exe", ["url.dll,FileProtocolHandler", parsed.toString()], {
        detached: true,
        stdio: "ignore",
      }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [parsed.toString()], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [parsed.toString()], { detached: true, stdio: "ignore" }).unref();
    }
    return { launched: true };
  } catch (err) {
    return { launched: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export async function exchangeGoogleOAuthCode(options: {
  code: string;
  state: string;
  expectedOwnerId?: string;
  expectedSessionBindingHash?: string | null;
  fetchImpl?: typeof fetch;
  tokenStore?: EncryptedGoogleTokenStore;
}): Promise<{ ownerId: string; status: PublicGoogleOAuthStatus }> {
  const stateRecord = consumeAndValidateOAuthState(options.state, {
    expectedOwnerId: options.expectedOwnerId,
    expectedSessionBindingHash: options.expectedSessionBindingHash,
  });
  const code = String(options.code || "").trim();
  if (!code) {
    throw new Error("Missing authorization code from Google callback.");
  }
  const clientCfg = getGoogleOAuthClientConfig();
  if (!clientCfg.clientId) {
    throw new Error("GOOGLE_OAUTH_CLIENT_ID is not configured.");
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const store = options.tokenStore ?? defaultTokenStore;

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientCfg.clientId,
    redirect_uri: stateRecord.redirectUri,
    code_verifier: stateRecord.codeVerifier,
  });
  if (clientCfg.clientSecret) {
    body.set("client_secret", clientCfg.clientSecret);
  }

  const tokenRes = await fetchFn(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const tokenJson = (await tokenRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!tokenRes.ok || typeof tokenJson.access_token !== "string") {
    throw new Error(
      redactGoogleSecrets(
        `Google token exchange failed (${tokenRes.status}): ${String(tokenJson.error_description || tokenJson.error || "invalid response")}`
      )
    );
  }

  const expiresInSec = typeof tokenJson.expires_in === "number" ? tokenJson.expires_in : 3600;
  const scopeStr = typeof tokenJson.scope === "string" ? tokenJson.scope : stateRecord.scopes.join(" ");
  let email: string | null = null;
  try {
    const profileRes = await fetchFn(GOOGLE_USERINFO_ENDPOINT, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (profileRes.ok) {
      const profileJson = (await profileRes.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof profileJson.email === "string") email = profileJson.email;
    }
  } catch {
    // non-fatal
  }

  const saved: StoredGoogleTokens = {
    accessToken: tokenJson.access_token,
    refreshToken: typeof tokenJson.refresh_token === "string" ? tokenJson.refresh_token : null,
    expiresAtMs: Date.now() + expiresInSec * 1000,
    scope: scopeStr,
    email,
    updatedAt: new Date().toISOString(),
  };
  store.save(stateRecord.ownerId, saved);

  return {
    ownerId: stateRecord.ownerId,
    status: getGoogleOAuthStatus(stateRecord.ownerId, store),
  };
}

export async function refreshGoogleAccessToken(
  ownerId: string,
  options?: { fetchImpl?: typeof fetch; tokenStore?: EncryptedGoogleTokenStore }
): Promise<StoredGoogleTokens> {
  const store = options?.tokenStore ?? defaultTokenStore;
  const current = store.load(ownerId);
  if (!current || !current.refreshToken) {
    throw new Error("No refresh token stored. Please reconnect Google in your normal system browser.");
  }
  const clientCfg = getGoogleOAuthClientConfig();
  if (!clientCfg.clientId) {
    throw new Error("GOOGLE_OAUTH_CLIENT_ID is not configured.");
  }
  const fetchFn = options?.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: current.refreshToken,
    client_id: clientCfg.clientId,
  });
  if (clientCfg.clientSecret) {
    body.set("client_secret", clientCfg.clientSecret);
  }
  const res = await fetchFn(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof json.access_token !== "string") {
    if (json.error === "invalid_grant") {
      store.delete(ownerId);
      throw new Error("Google authorization expired or was revoked. Please sign in again in your system browser.");
    }
    throw new Error(`Failed to refresh Google token (${res.status}).`);
  }
  const expiresInSec = typeof json.expires_in === "number" ? json.expires_in : 3600;
  const updated: StoredGoogleTokens = {
    ...current,
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : current.refreshToken,
    expiresAtMs: Date.now() + expiresInSec * 1000,
    scope: typeof json.scope === "string" ? json.scope : current.scope,
    updatedAt: new Date().toISOString(),
  };
  store.save(ownerId, updated);
  return updated;
}

export async function revokeGoogleOAuth(
  ownerId: string,
  options?: { fetchImpl?: typeof fetch; tokenStore?: EncryptedGoogleTokenStore }
): Promise<{ revoked: boolean }> {
  const store = options?.tokenStore ?? defaultTokenStore;
  const current = store.load(ownerId);
  const fetchFn = options?.fetchImpl ?? fetch;
  if (current) {
    const tokenToRevoke = current.refreshToken || current.accessToken;
    try {
      await fetchFn(GOOGLE_REVOKE_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: tokenToRevoke }).toString(),
      });
    } catch {
      // Always clear locally even if remote revoke fails offline
    }
  }
  store.delete(ownerId);
  return { revoked: true };
}

function buildServiceStatuses(grantedScopes: string[]): PublicGoogleServiceStatus[] {
  const grantedSet = new Set(grantedScopes);
  return GOOGLE_WORKSPACE_SERVICES_META.map((meta) => {
    const matched = [...meta.default_scopes, ...meta.optional_scopes].filter((s) => grantedSet.has(s));
    const missing = meta.default_scopes.filter((s) => !grantedSet.has(s));
    return {
      id: meta.id,
      name: meta.name,
      description: meta.description,
      default_scopes: meta.default_scopes,
      optional_scopes: meta.optional_scopes,
      granted_scopes: matched,
      missing_scopes: missing,
      connected: missing.length === 0,
      scope_labels: meta.scope_labels,
    };
  });
}

export function getGoogleOAuthStatus(
  ownerId: string,
  tokenStore: EncryptedGoogleTokenStore = defaultTokenStore
): PublicGoogleOAuthStatus {
  const cfg = getRuntimeConfig();
  const clientCfg = getGoogleOAuthClientConfig();
  const keyConfigured = tokenStore.hasKey();
  const stored = keyConfigured ? tokenStore.load(ownerId) : null;
  const scopes = stored ? stored.scope.split(/\s+/).filter(Boolean) : [];
  const expired = stored ? stored.expiresAtMs <= Date.now() + 30_000 : false;
  const oauthConfigError =
    cfg.executionMode === "local"
      ? !clientCfg.configured
        ? "GOOGLE_OAUTH_CLIENT_ID is not configured in local .env."
        : !keyConfigured
          ? "ZOP_OAUTH_ENCRYPTION_KEY is not configured in local .env."
          : null
      : null;

  let connectionState: GoogleConnectionState = "disconnected";
  if (cfg.executionMode === "local" && (!keyConfigured || !clientCfg.configured) && !stored) {
    connectionState = "config_missing";
  } else if (stored) {
    connectionState = expired && !stored.refreshToken ? "expired" : expired ? "expired" : "connected";
  }

  return {
    configured: clientCfg.configured,
    encryption_key_configured: keyConfigured,
    oauth_config_error: oauthConfigError,
    connection_state: connectionState,
    execution_mode: cfg.executionMode,
    system_browser_oauth_supported: cfg.executionMode === "local",
    connected: Boolean(stored),
    email: stored?.email ?? null,
    scopes,
    expires_at: stored ? new Date(stored.expiresAtMs).toISOString() : null,
    expired,
    has_refresh_token: Boolean(stored?.refreshToken),
    redirect_uri: cfg.executionMode === "local" ? clientCfg.redirectUri : null,
    services: buildServiceStatuses(scopes),
    note:
      cfg.executionMode === "cloud"
        ? "In Google AI Studio cloud mode, desktop loopback OAuth is disabled. Use Google Workspace client-side sign-in or open Google sites manually in your normal browser."
        : oauthConfigError
          ? oauthConfigError
          : null,
  };
}

export async function verifyGoogleOAuthConnection(
  ownerId: string,
  options?: {
    requiredScopes?: string[];
    fetchImpl?: typeof fetch;
    tokenStore?: EncryptedGoogleTokenStore;
  }
): Promise<{
  state: GoogleConnectionState;
  email: string | null;
  scopes: string[];
  missingScopes: string[];
  expiresAt: string | null;
  message: string;
}> {
  const store = options?.tokenStore ?? defaultTokenStore;
  if (!store.hasKey()) {
    return {
      state: "config_missing",
      email: null,
      scopes: [],
      missingScopes: options?.requiredScopes ?? [],
      expiresAt: null,
      message: "ZOP_OAUTH_ENCRYPTION_KEY is not configured in your local .env file.",
    };
  }
  let stored = store.load(ownerId);
  if (!stored) {
    return {
      state: "disconnected",
      email: null,
      scopes: [],
      missingScopes: options?.requiredScopes ?? [],
      expiresAt: null,
      message: "Google Workspace is not connected.",
    };
  }
  const fetchFn = options?.fetchImpl ?? fetch;

  if (stored.expiresAtMs <= Date.now() + 30_000) {
    if (!stored.refreshToken) {
      return {
        state: "expired",
        email: stored.email,
        scopes: stored.scope.split(/\s+/).filter(Boolean),
        missingScopes: options?.requiredScopes ?? [],
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        message: "Access token expired and no refresh token is stored. Reconnect Google Workspace.",
      };
    }
    try {
      stored = await refreshGoogleAccessToken(ownerId, { fetchImpl: fetchFn, tokenStore: store });
    } catch (err) {
      const msg = redactGoogleSecrets(err);
      const isRevoked = /revoked|invalid_grant/i.test(msg);
      return {
        state: isRevoked ? "revoked" : "expired",
        email: stored.email,
        scopes: stored.scope.split(/\s+/).filter(Boolean),
        missingScopes: options?.requiredScopes ?? [],
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        message: msg,
      };
    }
  }

  try {
    const res = await fetchFn(GOOGLE_USERINFO_ENDPOINT, {
      headers: { Authorization: `Bearer ${stored.accessToken}` },
    });
    if (res.status === 401) {
      return {
        state: "revoked",
        email: stored.email,
        scopes: stored.scope.split(/\s+/).filter(Boolean),
        missingScopes: options?.requiredScopes ?? [],
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        message: "Google rejected the access token (expired or revoked). Please reconnect Google Workspace.",
      };
    }
    if (res.status === 403) {
      return {
        state: "insufficient_permissions",
        email: stored.email,
        scopes: stored.scope.split(/\s+/).filter(Boolean),
        missingScopes: options?.requiredScopes ?? [],
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        message: "Google returned HTTP 403 (insufficient permissions).",
      };
    }
    if (!res.ok) {
      return {
        state: "expired",
        email: stored.email,
        scopes: stored.scope.split(/\s+/).filter(Boolean),
        missingScopes: options?.requiredScopes ?? [],
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        message: `Google connection check returned HTTP ${res.status}.`,
      };
    }
    const profile = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const verifiedEmail = typeof profile.email === "string" ? profile.email : stored.email;
    const grantedScopes = stored.scope.split(/\s+/).filter(Boolean);
    const grantedSet = new Set(grantedScopes);
    const missingScopes = (options?.requiredScopes ?? []).filter((s) => !grantedSet.has(s));
    if (missingScopes.length > 0) {
      return {
        state: "insufficient_permissions",
        email: verifiedEmail,
        scopes: grantedScopes,
        missingScopes,
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        message: `Connected, but missing required permissions: ${missingScopes.join(", ")}.`,
      };
    }
    return {
      state: "connected",
      email: verifiedEmail,
      scopes: grantedScopes,
      missingScopes: [],
      expiresAt: new Date(stored.expiresAtMs).toISOString(),
      message: `Connected and verified${verifiedEmail ? ` as ${verifiedEmail}` : ""}.`,
    };
  } catch (err) {
    return {
      state: "expired",
      email: stored.email,
      scopes: stored.scope.split(/\s+/).filter(Boolean),
      missingScopes: options?.requiredScopes ?? [],
      expiresAt: new Date(stored.expiresAtMs).toISOString(),
      message: `Verification failed: ${redactGoogleSecrets(err)}`,
    };
  }
}

export async function getValidGoogleAccessToken(
  ownerId: string,
  requiredScope?: string,
  options?: { fetchImpl?: typeof fetch; tokenStore?: EncryptedGoogleTokenStore }
): Promise<string> {
  const store = options?.tokenStore ?? defaultTokenStore;
  if (!store.hasKey()) {
    throw new Error("ZOP_OAUTH_ENCRYPTION_KEY is not configured in local .env.");
  }
  let stored = store.load(ownerId);
  if (!stored) {
    throw new Error("Google account is not connected via official OAuth.");
  }
  if (requiredScope) {
    const granted = new Set(stored.scope.split(/\s+/).filter(Boolean));
    if (!granted.has(requiredScope)) {
      throw new Error(
        `Insufficient Google permissions: missing required scope ${requiredScope}. Re-authorize with the needed permission.`
      );
    }
  }
  if (stored.expiresAtMs <= Date.now() + 30_000) {
    stored = await refreshGoogleAccessToken(ownerId, options);
  }
  return stored.accessToken;
}

export function isGoogleAuthRejectionText(text: string): boolean {
  return /couldn't sign you in|could not sign you in|this browser or app may not be secure|try using a different browser|automated test software.*google/i.test(
    String(text || "")
  );
}
