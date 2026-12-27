import dns from "node:dns/promises";
import net from "node:net";

const BLOCKED_HOSTS = new Set([
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "169.254.169.254",
  "0.0.0.0",
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice(7);
    if (net.isIPv4(mapped)) return isPrivateIpv4(mapped);
  }
  if (
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb") ||
    normalized.startsWith("ff")
  ) {
    return true;
  }
  return false;
}

export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) return isPrivateIpv4(ip);
  if (net.isIPv6(ip)) return isPrivateIpv6(ip);
  return true;
}

export interface UrlCheckOptions {
  blockPrivateNetworks?: boolean;
  appPort?: number;
  allowLocalDemo?: boolean;
}

export interface UrlValidationResult {
  allowed: boolean;
  normalizedUrl: string | null;
  reason?: string;
}

export function isAllowedLocalDemoUrl(parsed: URL, appPort: number): boolean {
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  return (
    isLoopback &&
    port === appPort &&
    (parsed.pathname.startsWith("/demo/") || parsed.pathname === "/api/demo/records")
  );
}

const DNS_CACHE_TTL_MS = 60_000;
const dnsSafetyCache = new Map<string, { allowed: boolean; reason?: string; expiresAt: number }>();

export async function validateNavigationUrl(
  rawUrl: string,
  options: UrlCheckOptions = {}
): Promise<UrlValidationResult> {
  const blockPrivate = options.blockPrivateNetworks ?? true;
  const appPort = options.appPort ?? Number(process.env.PORT || 3000);
  const allowLocalDemo = options.allowLocalDemo ?? true;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, normalizedUrl: null, reason: `Invalid URL: ${rawUrl}` };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      allowed: false,
      normalizedUrl: null,
      reason: `Unsupported URL scheme '${parsed.protocol}'. Only http: and https: are allowed.`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) {
    return { allowed: false, normalizedUrl: null, reason: "Missing hostname in URL." };
  }

  if (BLOCKED_HOSTS.has(host)) {
    return {
      allowed: false,
      normalizedUrl: null,
      reason: `Blocked cloud metadata or restricted host: ${host}`,
    };
  }

  // Strictly allow same-origin /demo/* target for built-in testing
  if (allowLocalDemo && isAllowedLocalDemoUrl(parsed, appPort)) {
    return { allowed: true, normalizedUrl: parsed.toString() };
  }

  if (!blockPrivate) {
    return { allowed: true, normalizedUrl: parsed.toString() };
  }

  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return {
      allowed: false,
      normalizedUrl: null,
      reason: `Access to local/internal host '${host}' is blocked for security.`,
    };
  }

  const strippedHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (net.isIP(strippedHost)) {
    if (isPrivateIp(strippedHost)) {
      return {
        allowed: false,
        normalizedUrl: null,
        reason: `Access to private/reserved IP '${strippedHost}' is blocked for security.`,
      };
    }
    return { allowed: true, normalizedUrl: parsed.toString() };
  }

  const cached = dnsSafetyCache.get(strippedHost);
  if (cached && cached.expiresAt > Date.now()) {
    if (!cached.allowed) {
      return { allowed: false, normalizedUrl: null, reason: cached.reason };
    }
    return { allowed: true, normalizedUrl: parsed.toString() };
  }

  try {
    const records = await dns.lookup(strippedHost, { all: true });
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        const reason = `Host '${host}' resolves to a restricted/private IP (${rec.address}).`;
        dnsSafetyCache.set(strippedHost, {
          allowed: false,
          reason,
          expiresAt: Date.now() + DNS_CACHE_TTL_MS,
        });
        return {
          allowed: false,
          normalizedUrl: null,
          reason,
        };
      }
    }
    dnsSafetyCache.set(strippedHost, {
      allowed: true,
      expiresAt: Date.now() + DNS_CACHE_TTL_MS,
    });
    if (dnsSafetyCache.size > 500) {
      const now = Date.now();
      for (const [k, v] of dnsSafetyCache) {
        if (v.expiresAt <= now) dnsSafetyCache.delete(k);
      }
    }
  } catch {
    // Allow DNS errors to surface naturally from Chromium navigation with clearer error details
  }

  return { allowed: true, normalizedUrl: parsed.toString() };
}
