import { isPrivateIp, isAllowedLocalDemoUrl, validateNavigationUrl } from "./urlSafety.ts";

export type AccessMethod =
  | "playwright"
  | "official_api"
  | "oauth_api"
  | "human_takeover"
  | "unsupported";

export type AccessRestrictionKind =
  | "none"
  | "captcha"
  | "mfa"
  | "bot_protection"
  | "login_required"
  | "google_embedded_auth_blocked"
  | "rate_limited"
  | "http_blocked"
  | "unsupported_site"
  | "network_error";

export interface GoogleServiceDefinition {
  id: string;
  name: string;
  hosts: string[];
  officialApiBase: string | null;
  recommendedScopes: string[];
  requiresWorkspaceOAuth: boolean;
  isInteractiveWebAppOnly: boolean;
  handoffNote: string;
}

export interface OfficialApiEndpointSpec {
  url: string;
  label: string;
  adapterId: string;
}

export interface OfficialApiAdapter {
  id: string;
  name: string;
  description: string;
  matchHosts: string[];
  apiHosts: string[];
  buildEndpoints: (parsedUrl: URL, query?: string) => OfficialApiEndpointSpec[];
  summarize: (data: unknown, sourceUrl: string) => {
    title: string;
    summary: string;
    records: Array<Record<string, unknown>>;
  };
}

export interface AccessDecision {
  method: AccessMethod;
  reason: string;
  hostname: string | null;
  normalizedUrl: string | null;
  googleService: {
    id: string;
    name: string;
    officialApiBase: string | null;
    recommendedScopes: string[];
    requiresWorkspaceOAuth: boolean;
    isInteractiveWebAppOnly: boolean;
    handoffNote: string;
  } | null;
  officialApiAdapter: {
    id: string;
    name: string;
    description: string;
    endpoints: OfficialApiEndpointSpec[];
  } | null;
  requiresOAuth: boolean;
  oauthSetupRequired: boolean;
  supportsBrowserFallback: boolean;
  unsupportedReason: string | null;
}

export type GoogleAuthContext =
  | "none"
  | "workspace_oauth"
  | "third_party_google_sso"
  | "google_account_auth";

export interface DetectedRestriction {
  kind: AccessRestrictionKind;
  message: string;
  retryAfterMs: number | null;
  recoverable: boolean;
  recommendedAction:
    | "none"
    | "retry_with_backoff"
    | "switch_to_official_api"
    | "google_oauth_handoff"
    | "third_party_google_sso"
    | "human_takeover"
    | "report_unsupported";
  url: string;
  httpStatus: number | null;
  googleService: GoogleServiceDefinition | null;
  officialApiAvailable: boolean;
  authContext?: GoogleAuthContext;
  originatingUrl?: string | null;
  originatingHost?: string | null;
}

export interface RecoveryPlan {
  action:
    | "retry_with_backoff"
    | "switch_to_official_api"
    | "google_oauth_handoff"
    | "human_takeover"
    | "report_unsupported";
  waitMs?: number;
  reason: string;
  apiEndpoints?: OfficialApiEndpointSpec[];
  googleService?: GoogleServiceDefinition | null;
  adapterId?: string | null;
}

export interface OfficialApiFetchResult {
  ok: boolean;
  status: number | null;
  finalUrl: string;
  contentType: string;
  data: unknown;
  textExcerpt: string;
  attempts: number;
  rateLimited: boolean;
  retryAfterMs: number | null;
  restriction: DetectedRestriction | null;
  error: string | null;
  adapterId?: string | null;
  summary?: {
    title: string;
    summary: string;
    records: Array<Record<string, unknown>>;
  } | null;
}

export interface AccessAttemptRecord {
  url: string;
  method: AccessMethod;
  status: "ok" | "recovered" | "paused" | "blocked" | "unsupported" | "error";
  restriction_kind?: AccessRestrictionKind;
  note?: string;
  adapter_id?: string | null;
  attempts?: number;
  timestamp: string;
}

const MAX_API_RETRIES = 2;
const MIN_RETRY_WAIT_MS = 500;
const MAX_RETRY_WAIT_MS = 20_000;
const MAX_API_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB cap
const MAX_REDIRECT_HOPS = 3;
const HONEST_USER_AGENT = "Z-Operator/1.0 (+autonomous-research-console)";

export const GOOGLE_SERVICES: GoogleServiceDefinition[] = [
  {
    id: "gmail",
    name: "Gmail",
    hosts: ["mail.google.com"],
    officialApiBase: "https://gmail.googleapis.com/gmail/v1",
    recommendedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: false,
    handoffNote:
      "Google blocks sign-in inside embedded Chromium. Use normal-browser Google OAuth with the official Gmail API (read-only scope).",
  },
  {
    id: "drive",
    name: "Google Drive",
    hosts: ["drive.google.com"],
    officialApiBase: "https://www.googleapis.com/drive/v3",
    recommendedScopes: ["https://www.googleapis.com/auth/drive.readonly"],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: false,
    handoffNote:
      "Google Drive requires official Drive API access via normal-browser OAuth (read-only scope), never embedded Chromium login.",
  },
  {
    id: "docs",
    name: "Google Docs",
    hosts: ["docs.google.com"],
    officialApiBase: "https://docs.googleapis.com/v1",
    recommendedScopes: ["https://www.googleapis.com/auth/documents.readonly"],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: false,
    handoffNote:
      "Google Docs requires official Docs API access via normal-browser OAuth (read-only scope). Note: /spreadsheets and /presentation paths map to Sheets/Slides APIs.",
  },
  {
    id: "sheets",
    name: "Google Sheets",
    hosts: ["sheets.google.com"],
    officialApiBase: "https://sheets.googleapis.com/v4",
    recommendedScopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: false,
    handoffNote:
      "Google Sheets requires official Sheets API access via normal-browser OAuth (read-only scope).",
  },
  {
    id: "slides",
    name: "Google Slides",
    hosts: ["slides.google.com"],
    officialApiBase: "https://slides.googleapis.com/v1",
    recommendedScopes: ["https://www.googleapis.com/auth/presentations.readonly"],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: false,
    handoffNote:
      "Google Slides requires official Slides API access via normal-browser OAuth (read-only scope).",
  },
  {
    id: "calendar",
    name: "Google Calendar",
    hosts: ["calendar.google.com"],
    officialApiBase: "https://www.googleapis.com/calendar/v3",
    recommendedScopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: false,
    handoffNote:
      "Google Calendar requires official Calendar API access via normal-browser OAuth (read-only scope).",
  },
  {
    id: "forms",
    name: "Google Forms",
    hosts: ["forms.google.com"],
    officialApiBase: "https://forms.googleapis.com/v1",
    recommendedScopes: ["https://www.googleapis.com/auth/forms.body.readonly"],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: false,
    handoffNote:
      "Google Forms requires official Forms API access via normal-browser OAuth (read-only scope).",
  },
  {
    id: "tasks",
    name: "Google Tasks",
    hosts: ["tasks.google.com"],
    officialApiBase: "https://tasks.googleapis.com/tasks/v1",
    recommendedScopes: ["https://www.googleapis.com/auth/tasks.readonly"],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: false,
    handoffNote:
      "Google Tasks requires official Tasks API access via normal-browser OAuth (read-only scope).",
  },
  {
    id: "keep",
    name: "Google Keep",
    hosts: ["keep.google.com"],
    officialApiBase: null,
    recommendedScopes: [],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: true,
    handoffNote:
      "Google Keep does not expose a public consumer REST API. Embedded Chromium sign-in is rejected by Google; manual access in your normal browser is required.",
  },
  {
    id: "meet",
    name: "Google Meet",
    hosts: ["meet.google.com"],
    officialApiBase: null,
    recommendedScopes: [],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: true,
    handoffNote:
      "Google Meet is an interactive real-time app requiring your normal browser and Google account. Embedded Chromium sign-in is not supported.",
  },
  {
    id: "gemini_web",
    name: "Gemini Web App",
    hosts: ["gemini.google.com", "aistudio.google.com"],
    officialApiBase: null,
    recommendedScopes: [],
    requiresWorkspaceOAuth: false,
    isInteractiveWebAppOnly: true,
    handoffNote:
      "Gemini web access is separate from Z-Operator's server-side Gemini API key integration. Embedded Google sign-in is rejected by Google; use your normal browser or the Gemini API directly.",
  },
  {
    id: "accounts",
    name: "Google Account Sign-In",
    hosts: ["accounts.google.com", "myaccount.google.com", "accounts.youtube.com"],
    officialApiBase: null,
    recommendedScopes: [],
    requiresWorkspaceOAuth: true,
    isInteractiveWebAppOnly: true,
    handoffNote:
      "Google rejects sign-in inside automated Chromium browsers. Stop retrying here and complete Google authorization through your normal browser using official OAuth.",
  },
];

export function matchGoogleService(rawUrl: string): GoogleServiceDefinition | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();

  // Distinguish Docs vs Sheets vs Slides vs Forms paths on docs.google.com
  if (host === "docs.google.com") {
    if (path.startsWith("/spreadsheets")) {
      return GOOGLE_SERVICES.find((s) => s.id === "sheets") || null;
    }
    if (path.startsWith("/presentation")) {
      return GOOGLE_SERVICES.find((s) => s.id === "slides") || null;
    }
    if (path.startsWith("/forms")) {
      return GOOGLE_SERVICES.find((s) => s.id === "forms") || null;
    }
    return GOOGLE_SERVICES.find((s) => s.id === "docs") || null;
  }

  for (const svc of GOOGLE_SERVICES) {
    if (svc.hosts.some((h) => host === h || host.endsWith(`.${h}`))) {
      return svc;
    }
  }
  return null;
}

function safeRecord(obj: unknown): Record<string, unknown> {
  return obj && typeof obj === "object" && !Array.isArray(obj)
    ? (obj as Record<string, unknown>)
    : {};
}

function truncate(val: unknown, max = 320): string {
  const s = String(val ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export const OFFICIAL_API_ADAPTERS: OfficialApiAdapter[] = [
  {
    id: "wikipedia_rest",
    name: "Wikipedia REST & MediaWiki API",
    description: "Official public read-only API for Wikipedia articles and search.",
    matchHosts: ["wikipedia.org"],
    apiHosts: ["wikipedia.org"],
    buildEndpoints: (parsedUrl, query) => {
      const hostParts = parsedUrl.hostname.toLowerCase().split(".");
      const wikiIdx = hostParts.indexOf("wikipedia");
      const lang =
        wikiIdx > 0 && /^[a-z-]{2,12}$/.test(hostParts[wikiIdx - 1])
          ? hostParts[wikiIdx - 1]
          : "en";
      const pathMatch = parsedUrl.pathname.match(/^\/wiki\/(.+)$/);
      const searchParam = parsedUrl.searchParams.get("search") || query || "";
      if (pathMatch?.[1] && !/^(Special:|Main_Page)/i.test(pathMatch[1])) {
        const title = encodeURIComponent(decodeURIComponent(pathMatch[1].split("#")[0]));
        return [
          {
            url: `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${title}`,
            label: "Wikipedia Article Summary API",
            adapterId: "wikipedia_rest",
          },
        ];
      }
      if (searchParam.trim()) {
        return [
          {
            url: `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
              searchParam.trim()
            )}&srlimit=10&format=json`,
            label: "Wikipedia Search API",
            adapterId: "wikipedia_rest",
          },
        ];
      }
      return [];
    },
    summarize: (data, sourceUrl) => {
      const obj = safeRecord(data);
      // REST summary payload
      if (typeof obj.title === "string" && typeof obj.extract === "string") {
        const contentUrls = safeRecord(obj.content_urls);
        const desktop = safeRecord(contentUrls.desktop);
        const pageUrl = String(desktop.page || sourceUrl);
        return {
          title: truncate(obj.title, 160),
          summary: truncate(obj.extract, 600),
          records: [
            {
              name: truncate(obj.title, 160),
              description: truncate(obj.description || "", 200),
              summary: truncate(obj.extract, 600),
              product_url: pageUrl,
              source_url: sourceUrl,
              access_method: "official_api",
              verification_status: "verified",
            },
          ],
        };
      }
      // MediaWiki search payload
      const queryObj = safeRecord(obj.query);
      const searchList = Array.isArray(queryObj.search) ? queryObj.search : [];
      const hostMatch = sourceUrl.match(/^https?:\/\/([^/]+)/i);
      const origin = hostMatch ? `https://${hostMatch[1]}` : "https://en.wikipedia.org";
      const records = searchList.slice(0, 10).map((entry) => {
        const item = safeRecord(entry);
        const title = String(item.title || "");
        const snippet = String(item.snippet || "").replace(/<[^>]+>/g, "");
        return {
          name: truncate(title, 160),
          description: truncate(snippet, 260),
          product_url: `${origin}/wiki/${encodeURIComponent(title.replace(/\s+/g, "_"))}`,
          source_url: sourceUrl,
          access_method: "official_api",
          verification_status: "verified",
        };
      });
      return {
        title: "Wikipedia Search Results",
        summary: `Retrieved ${records.length} result(s) from the official Wikipedia API.`,
        records,
      };
    },
  },
  {
    id: "github_rest",
    name: "GitHub Public REST API",
    description: "Official public read-only API for GitHub repositories, users, and search.",
    matchHosts: ["github.com", "api.github.com"],
    apiHosts: ["api.github.com"],
    buildEndpoints: (parsedUrl, query) => {
      const host = parsedUrl.hostname.toLowerCase();
      if (host === "api.github.com") {
        return [
          {
            url: parsedUrl.toString(),
            label: "GitHub REST API",
            adapterId: "github_rest",
          },
        ];
      }
      const parts = parsedUrl.pathname.split("/").filter(Boolean);
      const reserved = new Set([
        "features",
        "marketplace",
        "explore",
        "topics",
        "collections",
        "trending",
        "pricing",
        "enterprise",
        "login",
        "signup",
        "settings",
        "notifications",
        "pulls",
        "issues",
        "search",
        "about",
        "orgs",
      ]);
      if (parts.length >= 2 && !reserved.has(parts[0].toLowerCase())) {
        const owner = encodeURIComponent(parts[0]);
        const repo = encodeURIComponent(parts[1].replace(/\.git$/i, ""));
        return [
          {
            url: `https://api.github.com/repos/${owner}/${repo}`,
            label: "GitHub Repository API",
            adapterId: "github_rest",
          },
        ];
      }
      if (parts.length === 1 && !reserved.has(parts[0].toLowerCase())) {
        return [
          {
            url: `https://api.github.com/users/${encodeURIComponent(parts[0])}`,
            label: "GitHub User API",
            adapterId: "github_rest",
          },
        ];
      }
      const q = parsedUrl.searchParams.get("q") || query || "";
      if (q.trim()) {
        return [
          {
            url: `https://api.github.com/search/repositories?q=${encodeURIComponent(
              q.trim()
            )}&per_page=8`,
            label: "GitHub Repository Search API",
            adapterId: "github_rest",
          },
        ];
      }
      return [];
    },
    summarize: (data, sourceUrl) => {
      const obj = safeRecord(data);
      if (typeof obj.full_name === "string") {
        return {
          title: truncate(obj.full_name, 160),
          summary: truncate(obj.description || `GitHub repo ${obj.full_name}`, 400),
          records: [
            {
              name: truncate(obj.full_name, 160),
              description: truncate(obj.description || "", 320),
              stars: obj.stargazers_count ?? null,
              forks: obj.forks_count ?? null,
              language: obj.language ?? null,
              license: safeRecord(obj.license).spdx_id ?? null,
              updated_at: obj.updated_at ?? null,
              product_url: String(obj.html_url || sourceUrl),
              source_url: sourceUrl,
              access_method: "official_api",
              verification_status: "verified",
            },
          ],
        };
      }
      if (Array.isArray(obj.items)) {
        const records = obj.items.slice(0, 8).map((entry) => {
          const item = safeRecord(entry);
          return {
            name: truncate(item.full_name || item.name || "", 160),
            description: truncate(item.description || "", 260),
            stars: item.stargazers_count ?? null,
            language: item.language ?? null,
            product_url: String(item.html_url || sourceUrl),
            source_url: sourceUrl,
            access_method: "official_api",
            verification_status: "verified",
          };
        });
        return {
          title: "GitHub Repository Search",
          summary: `Retrieved ${records.length} repository record(s) from the official GitHub API.`,
          records,
        };
      }
      if (typeof obj.login === "string") {
        return {
          title: truncate(obj.name || obj.login, 120),
          summary: truncate(obj.bio || `GitHub user @${obj.login}`, 300),
          records: [
            {
              name: truncate(obj.name || obj.login, 120),
              handle: obj.login,
              description: truncate(obj.bio || "", 260),
              public_repos: obj.public_repos ?? null,
              followers: obj.followers ?? null,
              product_url: String(obj.html_url || sourceUrl),
              source_url: sourceUrl,
              access_method: "official_api",
              verification_status: "verified",
            },
          ],
        };
      }
      return {
        title: "GitHub API Response",
        summary: "Received JSON payload from api.github.com.",
        records: [],
      };
    },
  },
  {
    id: "hackernews_firebase",
    name: "Hacker News Official API",
    description: "Official public read-only Firebase JSON API for Hacker News.",
    matchHosts: ["news.ycombinator.com", "hacker-news.firebaseio.com"],
    apiHosts: ["hacker-news.firebaseio.com"],
    buildEndpoints: (parsedUrl) => {
      if (parsedUrl.hostname.toLowerCase() === "hacker-news.firebaseio.com") {
        return [
          {
            url: parsedUrl.toString(),
            label: "Hacker News Firebase API",
            adapterId: "hackernews_firebase",
          },
        ];
      }
      const id = parsedUrl.searchParams.get("id");
      if (id && /^\d+$/.test(id)) {
        return [
          {
            url: `https://hacker-news.firebaseio.com/v0/item/${id}.json`,
            label: "Hacker News Item API",
            adapterId: "hackernews_firebase",
          },
        ];
      }
      const path = parsedUrl.pathname.toLowerCase();
      if (path.includes("newest")) {
        return [
          {
            url: "https://hacker-news.firebaseio.com/v0/newstories.json",
            label: "Hacker News New Stories API",
            adapterId: "hackernews_firebase",
          },
        ];
      }
      return [
        {
          url: "https://hacker-news.firebaseio.com/v0/topstories.json",
          label: "Hacker News Top Stories API",
          adapterId: "hackernews_firebase",
        },
      ];
    },
    summarize: (data, sourceUrl) => {
      if (Array.isArray(data)) {
        const ids = data.slice(0, 15).map((v) => String(v));
        return {
          title: "Hacker News Story IDs",
          summary: `Retrieved ${data.length} story ID(s) from the official Hacker News API (showing first ${ids.length}: ${ids.join(", ")}).`,
          records: ids.slice(0, 10).map((id) => ({
            name: `HN Story ${id}`,
            id,
            product_url: `https://news.ycombinator.com/item?id=${id}`,
            source_url: sourceUrl,
            access_method: "official_api",
            verification_status: "partial",
          })),
        };
      }
      const obj = safeRecord(data);
      if (obj.id) {
        return {
          title: truncate(obj.title || `HN Item ${obj.id}`, 180),
          summary: truncate(obj.text || `${obj.title || "Item"} (${obj.score ?? 0} points)`, 400),
          records: [
            {
              name: truncate(obj.title || `HN Item ${obj.id}`, 180),
              author: obj.by ?? null,
              score: obj.score ?? null,
              comments: obj.descendants ?? null,
              product_url: String(obj.url || `https://news.ycombinator.com/item?id=${obj.id}`),
              source_url: sourceUrl,
              access_method: "official_api",
              verification_status: "verified",
            },
          ],
        };
      }
      return { title: "Hacker News API", summary: "Retrieved JSON data.", records: [] };
    },
  },
  {
    id: "openlibrary_api",
    name: "Open Library Public API",
    description: "Official public read-only API for books, ISBNs, and works.",
    matchHosts: ["openlibrary.org"],
    apiHosts: ["openlibrary.org"],
    buildEndpoints: (parsedUrl, query) => {
      const path = parsedUrl.pathname;
      const isbnMatch = path.match(/^\/isbn\/([0-9Xx-]+)/);
      if (isbnMatch?.[1]) {
        return [
          {
            url: `https://openlibrary.org/isbn/${encodeURIComponent(isbnMatch[1])}.json`,
            label: "Open Library ISBN API",
            adapterId: "openlibrary_api",
          },
        ];
      }
      const workMatch = path.match(/^\/(works|books)\/(OL[0-9A-Za-z]+)/);
      if (workMatch?.[1] && workMatch?.[2]) {
        return [
          {
            url: `https://openlibrary.org/${workMatch[1]}/${workMatch[2]}.json`,
            label: "Open Library Book API",
            adapterId: "openlibrary_api",
          },
        ];
      }
      const q = parsedUrl.searchParams.get("q") || query || "";
      if (q.trim()) {
        return [
          {
            url: `https://openlibrary.org/search.json?q=${encodeURIComponent(q.trim())}&limit=10`,
            label: "Open Library Search API",
            adapterId: "openlibrary_api",
          },
        ];
      }
      return [];
    },
    summarize: (data, sourceUrl) => {
      const obj = safeRecord(data);
      if (Array.isArray(obj.docs)) {
        const records = obj.docs.slice(0, 10).map((entry) => {
          const doc = safeRecord(entry);
          const key = String(doc.key || "");
          return {
            name: truncate(doc.title || "", 180),
            author: Array.isArray(doc.author_name) ? doc.author_name.slice(0, 3).join(", ") : null,
            first_publish_year: doc.first_publish_year ?? null,
            product_url: key ? `https://openlibrary.org${key}` : sourceUrl,
            source_url: sourceUrl,
            access_method: "official_api",
            verification_status: "verified",
          };
        });
        return {
          title: "Open Library Search",
          summary: `Retrieved ${records.length} book record(s) from the official Open Library API.`,
          records,
        };
      }
      if (typeof obj.title === "string") {
        const key = String(obj.key || "");
        return {
          title: truncate(obj.title, 180),
          summary: truncate(
            typeof obj.description === "string"
              ? obj.description
              : safeRecord(obj.description).value || obj.publish_date || obj.title,
            400
          ),
          records: [
            {
              name: truncate(obj.title, 180),
              publish_date: obj.publish_date ?? null,
              number_of_pages: obj.number_of_pages ?? null,
              product_url: key ? `https://openlibrary.org${key}` : sourceUrl,
              source_url: sourceUrl,
              access_method: "official_api",
              verification_status: "verified",
            },
          ],
        };
      }
      return { title: "Open Library API", summary: "Retrieved JSON data.", records: [] };
    },
  },
  {
    id: "npm_registry",
    name: "npm Registry Public API",
    description: "Official public read-only API for npm packages and search.",
    matchHosts: ["npmjs.com", "registry.npmjs.org"],
    apiHosts: ["registry.npmjs.org"],
    buildEndpoints: (parsedUrl, query) => {
      const host = parsedUrl.hostname.toLowerCase();
      if (host === "registry.npmjs.org") {
        return [
          {
            url: parsedUrl.toString(),
            label: "npm Registry API",
            adapterId: "npm_registry",
          },
        ];
      }
      const pkgMatch = parsedUrl.pathname.match(/^\/package\/(.+)$/);
      if (pkgMatch?.[1]) {
        const pkg = decodeURIComponent(pkgMatch[1]).replace(/\/+$/, "");
        return [
          {
            url: `https://registry.npmjs.org/${encodeURIComponent(pkg).replace(/%40/g, "@").replace(/%2F/g, "/")}`,
            label: "npm Package Metadata API",
            adapterId: "npm_registry",
          },
        ];
      }
      const q = parsedUrl.searchParams.get("q") || query || "";
      if (q.trim()) {
        return [
          {
            url: `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(
              q.trim()
            )}&size=10`,
            label: "npm Package Search API",
            adapterId: "npm_registry",
          },
        ];
      }
      return [];
    },
    summarize: (data, sourceUrl) => {
      const obj = safeRecord(data);
      if (typeof obj.name === "string" && obj["dist-tags"]) {
        const distTags = safeRecord(obj["dist-tags"]);
        return {
          title: truncate(obj.name, 140),
          summary: truncate(obj.description || `npm package ${obj.name}`, 360),
          records: [
            {
              name: truncate(obj.name, 140),
              version: distTags.latest ?? null,
              description: truncate(obj.description || "", 280),
              license: typeof obj.license === "string" ? obj.license : null,
              product_url: `https://www.npmjs.com/package/${obj.name}`,
              source_url: sourceUrl,
              access_method: "official_api",
              verification_status: "verified",
            },
          ],
        };
      }
      if (Array.isArray(obj.objects)) {
        const records = obj.objects.slice(0, 10).map((entry) => {
          const pkg = safeRecord(safeRecord(entry).package);
          const links = safeRecord(pkg.links);
          return {
            name: truncate(pkg.name || "", 140),
            version: pkg.version ?? null,
            description: truncate(pkg.description || "", 240),
            product_url: String(links.npm || sourceUrl),
            source_url: sourceUrl,
            access_method: "official_api",
            verification_status: "verified",
          };
        });
        return {
          title: "npm Package Search",
          summary: `Retrieved ${records.length} package(s) from the official npm Registry API.`,
          records,
        };
      }
      return { title: "npm Registry API", summary: "Retrieved JSON data.", records: [] };
    },
  },
  {
    id: "pypi_json",
    name: "PyPI Public JSON API",
    description: "Official public read-only API for Python package metadata.",
    matchHosts: ["pypi.org"],
    apiHosts: ["pypi.org"],
    buildEndpoints: (parsedUrl) => {
      const m = parsedUrl.pathname.match(/^\/project\/([^/]+)/);
      if (m?.[1]) {
        return [
          {
            url: `https://pypi.org/pypi/${encodeURIComponent(m[1])}/json`,
            label: "PyPI Package JSON API",
            adapterId: "pypi_json",
          },
        ];
      }
      if (parsedUrl.pathname.endsWith("/json") && parsedUrl.pathname.startsWith("/pypi/")) {
        return [{ url: parsedUrl.toString(), label: "PyPI Package JSON API", adapterId: "pypi_json" }];
      }
      return [];
    },
    summarize: (data, sourceUrl) => {
      const info = safeRecord(safeRecord(data).info);
      if (typeof info.name === "string") {
        return {
          title: truncate(info.name, 140),
          summary: truncate(info.summary || `PyPI package ${info.name}`, 360),
          records: [
            {
              name: truncate(info.name, 140),
              version: info.version ?? null,
              description: truncate(info.summary || "", 280),
              license: info.license ?? null,
              product_url: String(info.project_url || info.package_url || sourceUrl),
              source_url: sourceUrl,
              access_method: "official_api",
              verification_status: "verified",
            },
          ],
        };
      }
      return { title: "PyPI API", summary: "Retrieved JSON data.", records: [] };
    },
  },
  {
    id: "stackexchange_api",
    name: "Stack Exchange Public API",
    description: "Official public read-only API for Stack Overflow and Stack Exchange Q&A.",
    matchHosts: ["stackoverflow.com", "stackexchange.com", "api.stackexchange.com"],
    apiHosts: ["api.stackexchange.com"],
    buildEndpoints: (parsedUrl, query) => {
      const host = parsedUrl.hostname.toLowerCase();
      if (host === "api.stackexchange.com") {
        return [{ url: parsedUrl.toString(), label: "Stack Exchange API", adapterId: "stackexchange_api" }];
      }
      const site = host.includes("stackoverflow.com")
        ? "stackoverflow"
        : host.replace(/\.stackexchange\.com$/, "");
      const qMatch = parsedUrl.pathname.match(/^\/questions\/(\d+)/);
      if (qMatch?.[1]) {
        return [
          {
            url: `https://api.stackexchange.com/2.3/questions/${qMatch[1]}?order=desc&sort=activity&site=${encodeURIComponent(
              site
            )}&filter=withbody`,
            label: "Stack Exchange Question API",
            adapterId: "stackexchange_api",
          },
        ];
      }
      const q = parsedUrl.searchParams.get("q") || query || "";
      if (q.trim()) {
        return [
          {
            url: `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(
              q.trim()
            )}&site=${encodeURIComponent(site)}&pagesize=8`,
            label: "Stack Exchange Search API",
            adapterId: "stackexchange_api",
          },
        ];
      }
      return [];
    },
    summarize: (data, sourceUrl) => {
      const items = Array.isArray(safeRecord(data).items)
        ? (safeRecord(data).items as unknown[])
        : [];
      const records = items.slice(0, 8).map((entry) => {
        const it = safeRecord(entry);
        return {
          name: truncate(it.title || "", 180),
          score: it.score ?? null,
          is_answered: it.is_answered ?? null,
          answer_count: it.answer_count ?? null,
          product_url: String(it.link || sourceUrl),
          source_url: sourceUrl,
          access_method: "official_api",
          verification_status: "verified",
        };
      });
      return {
        title: "Stack Exchange API",
        summary: `Retrieved ${records.length} Q&A record(s) from the official Stack Exchange API.`,
        records,
      };
    },
  },
  {
    id: "arxiv_api",
    name: "arXiv Official Export API",
    description: "Official public read-only Atom XML API for scientific preprints.",
    matchHosts: ["arxiv.org", "export.arxiv.org"],
    apiHosts: ["export.arxiv.org"],
    buildEndpoints: (parsedUrl, query) => {
      const idMatch = parsedUrl.pathname.match(/^\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/);
      if (idMatch?.[1]) {
        return [
          {
            url: `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(idMatch[1])}`,
            label: "arXiv Paper API",
            adapterId: "arxiv_api",
          },
        ];
      }
      const q = parsedUrl.searchParams.get("query") || query || "";
      if (q.trim()) {
        return [
          {
            url: `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(
              q.trim()
            )}&max_results=8`,
            label: "arXiv Search API",
            adapterId: "arxiv_api",
          },
        ];
      }
      return [];
    },
    summarize: (data, sourceUrl) => {
      const xml = typeof data === "string" ? data : "";
      const entries = xml.split("<entry>").slice(1, 9);
      const records = entries.map((chunk) => {
        const title = (chunk.match(/<title>([\s\S]*?)<\/title>/)?.[1] || "")
          .replace(/\s+/g, " ")
          .trim();
        const summary = (chunk.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] || "")
          .replace(/\s+/g, " ")
          .trim();
        const id = (chunk.match(/<id>([\s\S]*?)<\/id>/)?.[1] || "").trim();
        return {
          name: truncate(title, 180),
          summary: truncate(summary, 320),
          product_url: id || sourceUrl,
          source_url: sourceUrl,
          access_method: "official_api",
          verification_status: title ? "verified" : "partial",
        };
      });
      return {
        title: "arXiv Export API",
        summary: `Retrieved ${records.length} paper record(s) from the official arXiv API.`,
        records,
      };
    },
  },
];

function hostMatches(hostname: string, pattern: string): boolean {
  const h = hostname.toLowerCase();
  const p = pattern.toLowerCase();
  return h === p || h.endsWith(`.${p}`);
}

export function findOfficialApiAdapter(rawUrl: string): OfficialApiAdapter | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  for (const adapter of OFFICIAL_API_ADAPTERS) {
    if (adapter.matchHosts.some((p) => hostMatches(host, p))) {
      return adapter;
    }
  }
  return null;
}

export function isAllowlistedOfficialApiHost(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return OFFICIAL_API_ADAPTERS.some((a) => a.apiHosts.some((p) => hostMatches(host, p)));
}

export function classifyAccessStrategy(
  rawUrl: string,
  options?: {
    query?: string;
    appPort?: number;
    blockPrivateNetworks?: boolean;
  }
): AccessDecision {
  const trimmed = String(rawUrl || "").trim();
  const appPort = options?.appPort ?? Number(process.env.PORT || 3000);
  const blockPrivate = options?.blockPrivateNetworks ?? true;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      method: "unsupported",
      reason: `Invalid URL format: "${trimmed}".`,
      hostname: null,
      normalizedUrl: null,
      googleService: null,
      officialApiAdapter: null,
      requiresOAuth: false,
      oauthSetupRequired: false,
      supportsBrowserFallback: false,
      unsupportedReason: "URL is malformed or missing a valid http/https scheme.",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      method: "unsupported",
      reason: `Unsupported protocol "${parsed.protocol}". Only http: and https: websites are supported.`,
      hostname: parsed.hostname || null,
      normalizedUrl: null,
      googleService: null,
      officialApiAdapter: null,
      requiresOAuth: false,
      oauthSetupRequired: false,
      supportsBrowserFallback: false,
      unsupportedReason: `Protocol ${parsed.protocol} is blocked for security.`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const strippedHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const isDemoLocal = isAllowedLocalDemoUrl(parsed, appPort);

  if (!isDemoLocal && blockPrivate) {
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host === "metadata.google.internal" ||
      host === "169.254.169.254" ||
      host === "0.0.0.0" ||
      (strippedHost && /^[0-9a-f:.]+$/i.test(strippedHost) && (strippedHost.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(strippedHost)) && isPrivateIp(strippedHost))
    ) {
      return {
        method: "unsupported",
        reason: `Local, private, or cloud metadata host "${host}" is blocked for security.`,
        hostname: host,
        normalizedUrl: null,
        googleService: null,
        officialApiAdapter: null,
        requiresOAuth: false,
        oauthSetupRequired: false,
        supportsBrowserFallback: false,
        unsupportedReason: "Private/internal network targets are not permitted.",
      };
    }
  }

  // 1. Google services -> NEVER embedded Chromium sign-in!
  const googleSvc = matchGoogleService(parsed.toString());
  if (googleSvc) {
    return {
      method: "oauth_api",
      reason: googleSvc.handoffNote,
      hostname: host,
      normalizedUrl: parsed.toString(),
      googleService: {
        id: googleSvc.id,
        name: googleSvc.name,
        officialApiBase: googleSvc.officialApiBase,
        recommendedScopes: googleSvc.recommendedScopes,
        requiresWorkspaceOAuth: googleSvc.requiresWorkspaceOAuth,
        isInteractiveWebAppOnly: googleSvc.isInteractiveWebAppOnly,
        handoffNote: googleSvc.handoffNote,
      },
      officialApiAdapter: null,
      requiresOAuth: true,
      oauthSetupRequired: googleSvc.requiresWorkspaceOAuth,
      supportsBrowserFallback: false,
      unsupportedReason: googleSvc.isInteractiveWebAppOnly
        ? `${googleSvc.name} does not allow embedded Chromium login and has no public consumer REST API for this action.`
        : null,
    };
  }

  // 2. Official public read-only APIs
  const adapter = findOfficialApiAdapter(parsed.toString());
  if (adapter) {
    const endpoints = adapter.buildEndpoints(parsed, options?.query);
    if (endpoints.length > 0) {
      return {
        method: "official_api",
        reason: `Official read-only API available via ${adapter.name}. Preferring structured API access over scraping.`,
        hostname: host,
        normalizedUrl: parsed.toString(),
        googleService: null,
        officialApiAdapter: {
          id: adapter.id,
          name: adapter.name,
          description: adapter.description,
          endpoints,
        },
        requiresOAuth: false,
        oauthSetupRequired: false,
        supportsBrowserFallback: true,
        unsupportedReason: null,
      };
    }
  }

  // 3. General dynamic websites -> Playwright/Chromium browser automation
  return {
    method: "playwright",
    reason: "No official public API adapter matched this URL; using Playwright/Chromium browser automation.",
    hostname: host,
    normalizedUrl: parsed.toString(),
    googleService: null,
    officialApiAdapter: adapter
      ? {
          id: adapter.id,
          name: adapter.name,
          description: adapter.description,
          endpoints: [],
        }
      : null,
    requiresOAuth: false,
    oauthSetupRequired: false,
    supportsBrowserFallback: true,
    unsupportedReason: null,
  };
}

export function parseRetryAfterMs(headerValue: string | null | undefined): number | null {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(Math.max(Math.round(secs * 1000), MIN_RETRY_WAIT_MS), MAX_RETRY_WAIT_MS);
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) {
      return Math.min(Math.max(delta, MIN_RETRY_WAIT_MS), MAX_RETRY_WAIT_MS);
    }
    return MIN_RETRY_WAIT_MS;
  }

  return null;
}

function isGoogleOwnedHost(hostname: string): boolean {
  const h = String(hostname || "").toLowerCase();
  if (!h) return false;
  return (
    h === "google.com" ||
    h.endsWith(".google.com") ||
    h === "youtube.com" ||
    h.endsWith(".youtube.com") ||
    h === "googleusercontent.com" ||
    h.endsWith(".googleusercontent.com") ||
    h === "gstatic.com" ||
    h.endsWith(".gstatic.com") ||
    h === "googleapis.com" ||
    h.endsWith(".googleapis.com")
  );
}

function safeExtractHost(rawUrl: string | null | undefined): string | null {
  const s = String(rawUrl || "").trim();
  if (!s) return null;
  try {
    return new URL(s).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function classifyGoogleAuthContext(input: {
  url: string;
  previousUrl?: string | null;
  originatingUrl?: string | null;
  visibleText?: string | null;
}): {
  authContext: GoogleAuthContext;
  originatingUrl: string | null;
  originatingHost: string | null;
} {
  const rawUrl = String(input.url || "");
  const currentHost = safeExtractHost(rawUrl);
  const currentService = matchGoogleService(rawUrl);

  // Check if URL itself is a Google Workspace 1P service (not accounts.google.com)
  if (currentService && currentService.id !== "accounts") {
    return {
      authContext: "workspace_oauth",
      originatingUrl: input.originatingUrl || input.previousUrl || rawUrl,
      originatingHost: currentHost,
    };
  }

  // Inspect redirect_uri / continue / service query parameters on accounts.google.com
  let redirectTargetHost: string | null = null;
  let redirectTargetUrl: string | null = null;
  if (currentHost === "accounts.google.com") {
    try {
      const parsed = new URL(rawUrl);
      const continueParam =
        parsed.searchParams.get("continue") ||
        parsed.searchParams.get("redirect_uri") ||
        parsed.searchParams.get("followup") ||
        "";
      if (continueParam) {
        const candidateHost = safeExtractHost(continueParam);
        if (candidateHost && !isGoogleOwnedHost(candidateHost)) {
          redirectTargetHost = candidateHost;
          redirectTargetUrl = continueParam;
        } else if (candidateHost && isGoogleOwnedHost(candidateHost)) {
          const targetSvc = matchGoogleService(continueParam);
          if (targetSvc && targetSvc.id !== "accounts") {
            return {
              authContext: "workspace_oauth",
              originatingUrl: continueParam,
              originatingHost: candidateHost,
            };
          }
        }
      }
      // Google Workspace service query param (e.g. ?service=mail)
      const serviceParam = (parsed.searchParams.get("service") || "").toLowerCase();
      if (["mail", "wise", "writely", "cl", "oz", "youtube"].includes(serviceParam)) {
        return {
          authContext: "workspace_oauth",
          originatingUrl: input.originatingUrl || input.previousUrl || null,
          originatingHost: currentHost,
        };
      }
    } catch {
      // ignore malformed URL
    }
  }

  if (redirectTargetHost) {
    return {
      authContext: "third_party_google_sso",
      originatingUrl: redirectTargetUrl || input.originatingUrl || input.previousUrl || null,
      originatingHost: redirectTargetHost,
    };
  }

  // Check caller-provided previous/originating URL
  const originCandidate = input.originatingUrl || input.previousUrl || null;
  const originHost = safeExtractHost(originCandidate);
  if (originHost && !isGoogleOwnedHost(originHost)) {
    return {
      authContext: "third_party_google_sso",
      originatingUrl: originCandidate,
      originatingHost: originHost,
    };
  }

  // Also check if an accounts.google.com OAuth page explicitly names a third-party app in "to continue to <site>"
  if (
    currentHost === "accounts.google.com" &&
    /to continue to\s+[a-z0-9][a-z0-9.-]*\.[a-z]{2,}/i.test(String(input.visibleText || ""))
  ) {
    const m = String(input.visibleText || "").match(/to continue to\s+([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/i);
    const mentionedHost = m?.[1]?.toLowerCase() || null;
    if (mentionedHost && !isGoogleOwnedHost(mentionedHost)) {
      return {
        authContext: "third_party_google_sso",
        originatingUrl: originCandidate || `https://${mentionedHost}`,
        originatingHost: mentionedHost,
      };
    }
  }

  if (currentHost === "accounts.google.com" || currentHost === "myaccount.google.com") {
    return {
      authContext: "google_account_auth",
      originatingUrl: originCandidate,
      originatingHost: originHost || currentHost,
    };
  }

  return {
    authContext: "none",
    originatingUrl: originCandidate,
    originatingHost: originHost,
  };
}

export function detectAccessRestriction(input: {
  url: string;
  previousUrl?: string | null;
  originatingUrl?: string | null;
  httpStatus?: number | null;
  retryAfterHeader?: string | null;
  title?: string | null;
  visibleText?: string | null;
  authChallengeDetected?: string | null;
  accessBlockedReason?: string | null;
  errorMessage?: string | null;
}): DetectedRestriction {
  const url = String(input.url || "");
  const title = String(input.title || "");
  const text = String(input.visibleText || "").slice(0, 2000);
  const authNote = String(input.authChallengeDetected || "");
  const blockNote = String(input.accessBlockedReason || "");
  const errMsg = String(input.errorMessage || "");
  const httpStatus = typeof input.httpStatus === "number" ? input.httpStatus : null;
  const combined = `${title} ${text} ${authNote} ${blockNote} ${errMsg}`.toLowerCase();

  const googleService = matchGoogleService(url);
  const adapter = findOfficialApiAdapter(url);
  const officialApiAvailable = Boolean(
    adapter &&
      (() => {
        try {
          return adapter.buildEndpoints(new URL(url)).length > 0;
        } catch {
          return false;
        }
      })()
  );

  // 1. Google embedded sign-in / OAuth / third-party "Continue with Google" SSO
  const isGoogleAuthRejectText =
    /this browser or app may not be secure|couldn't sign you in|could not sign you in|try using a different browser|use a supported browser|automated test software.*google/.test(
      combined
    );
  const isGoogleSignInHost =
    googleService?.id === "accounts" ||
    /accounts\.google\.com\/(signin|v3\/signin|o\/oauth2|ServiceLogin|AccountChooser)/i.test(url);

  if (isGoogleAuthRejectText || isGoogleSignInHost) {
    const googleCtx = classifyGoogleAuthContext({
      url,
      previousUrl: input.previousUrl,
      originatingUrl: input.originatingUrl,
      visibleText: `${title}\n${text}`,
    });
    if (googleCtx.authContext === "third_party_google_sso") {
      return {
        kind: "google_embedded_auth_blocked",
        message: `Third-party "Continue with Google" sign-in detected${googleCtx.originatingHost ? ` for ${googleCtx.originatingHost}` : ""}. Google Workspace API OAuth does NOT authenticate third-party websites. Take over the persistent local Edge browser to sign in manually, then click Return Control.`,
        retryAfterMs: null,
        recoverable: true,
        recommendedAction: "third_party_google_sso",
        url,
        httpStatus,
        googleService: null,
        officialApiAvailable: false,
        authContext: "third_party_google_sso",
        originatingUrl: googleCtx.originatingUrl,
        originatingHost: googleCtx.originatingHost,
      };
    }
    return {
      kind: "google_embedded_auth_blocked",
      message:
        googleCtx.authContext === "workspace_oauth"
          ? "Google rejects sign-in inside automated browsers. Connect this Google Workspace service via official OAuth 2.0 + PKCE in Integrations instead."
          : "Google rejects sign-in inside automated Chromium browsers. Complete sign-in manually in your persistent local Edge browser or use official Google Workspace OAuth for Gmail, Drive, Docs, Sheets, and Calendar.",
      retryAfterMs: null,
      recoverable: true,
      recommendedAction: "google_oauth_handoff",
      url,
      httpStatus,
      googleService: googleService || GOOGLE_SERVICES.find((s) => s.id === "accounts") || null,
      officialApiAvailable: false,
      authContext: googleCtx.authContext === "none" ? "google_account_auth" : googleCtx.authContext,
      originatingUrl: googleCtx.originatingUrl,
      originatingHost: googleCtx.originatingHost,
    };
  }

  // 2. Rate limiting (HTTP 429 or explicit Retry-After / 1015 / too many requests)
  const retryAfterMs = parseRetryAfterMs(input.retryAfterHeader);
  if (
    httpStatus === 429 ||
    (httpStatus === 503 && retryAfterMs !== null) ||
    /\b(too many requests|rate limit exceeded|rate-limited|error 1015|slow down|throttled)\b/i.test(
      combined
    )
  ) {
    return {
      kind: "rate_limited",
      message: `Rate limit encountered (HTTP ${httpStatus ?? "429/limit"}). Will honor Retry-After backoff legitimately instead of hammering the site.`,
      retryAfterMs: retryAfterMs ?? 2_500,
      recoverable: true,
      recommendedAction: "retry_with_backoff",
      url,
      httpStatus,
      googleService,
      officialApiAvailable,
    };
  }

  // 3. CAPTCHA / human verification
  if (
    /captcha|recaptcha|hcaptcha|turnstile|i am not a robot|verify you are human|are you a robot|robot check|solve the puzzle/.test(
      combined
    )
  ) {
    return {
      kind: "captcha",
      message: authNote || "CAPTCHA or human verification challenge detected. Human takeover is required — Z-Operator never bypasses CAPTCHAs.",
      retryAfterMs: null,
      recoverable: true,
      recommendedAction: officialApiAvailable ? "switch_to_official_api" : "human_takeover",
      url,
      httpStatus,
      googleService,
      officialApiAvailable,
    };
  }

  // 4. MFA / OTP / passkey
  if (
    /\b(mfa|2fa|two-factor|multi-factor|one-time[- ]?(?:code|password|passcode)|otp|authenticator app|verify your identity|verification code)\b/i.test(
      combined
    )
  ) {
    return {
      kind: "mfa",
      message: authNote || "Multi-factor authentication / verification code prompt detected. Complete it via human takeover.",
      retryAfterMs: null,
      recoverable: true,
      recommendedAction: "human_takeover",
      url,
      httpStatus,
      googleService,
      officialApiAvailable,
    };
  }

  // 5. Bot protection (Cloudflare, Akamai, PerimeterX, DataDome, Incapsula, Amazon Robot Check)
  if (
    /attention required! \| cloudflare|just a moment\.\.\.|checking your browser|performing security verification|error 1020|pardon our interruption|access denied|you have been blocked|request blocked|to discuss automated access|datadome|perimeterx|incapsula/.test(
      combined
    )
  ) {
    return {
      kind: "bot_protection",
      message:
        blockNote ||
        "Website displayed automated-access / bot protection. Z-Operator does not bypass protections or spoof fingerprints.",
      retryAfterMs: null,
      recoverable: officialApiAvailable,
      recommendedAction: officialApiAvailable ? "switch_to_official_api" : "human_takeover",
      url,
      httpStatus,
      googleService,
      officialApiAvailable,
    };
  }

  // 6. Login restriction (Google routes to OAuth handoff; others to human takeover)
  if (
    httpStatus === 401 ||
    /sign-in form with password|please sign in to continue|please log in|authentication required|session expired/.test(
      combined
    )
  ) {
    if (googleService) {
      return {
        kind: "google_embedded_auth_blocked",
        message: googleService.handoffNote,
        retryAfterMs: null,
        recoverable: true,
        recommendedAction: "google_oauth_handoff",
        url,
        httpStatus,
        googleService,
        officialApiAvailable: false,
      };
    }
    return {
      kind: "login_required",
      message: authNote || "Website requires signing in before viewing this content. Complete login via human takeover.",
      retryAfterMs: null,
      recoverable: true,
      recommendedAction: "human_takeover",
      url,
      httpStatus,
      googleService: null,
      officialApiAvailable,
    };
  }

  // 7. HTTP 403 / 451 / geo-block / paywall
  if (
    httpStatus === 403 ||
    httpStatus === 451 ||
    /403 forbidden|unavailable for legal reasons|not available in your country|subscribe to continue reading|paywall/.test(
      combined
    )
  ) {
    return {
      kind: "http_blocked",
      message: `Access restricted (HTTP ${httpStatus ?? "403/451"}). ${
        officialApiAvailable
          ? "Official public API is available as a legitimate fallback."
          : "No official API fallback is available for this site."
      }`,
      retryAfterMs: null,
      recoverable: officialApiAvailable,
      recommendedAction: officialApiAvailable ? "switch_to_official_api" : "report_unsupported",
      url,
      httpStatus,
      googleService,
      officialApiAvailable,
    };
  }

  // 8. Network / unsupported error
  if (
    /enotfound|econnrefused|etimedout|err_name_not_resolved|err_connection|unsupported url scheme|blocked cloud metadata|private\/reserved ip/.test(
      combined
    )
  ) {
    const isUnsupported = /unsupported url scheme|blocked cloud metadata|private\/reserved ip/.test(
      combined
    );
    return {
      kind: isUnsupported ? "unsupported_site" : "network_error",
      message: errMsg || "Website could not be reached.",
      retryAfterMs: null,
      recoverable: false,
      recommendedAction: "report_unsupported",
      url,
      httpStatus,
      googleService,
      officialApiAvailable: false,
    };
  }

  return {
    kind: "none",
    message: "",
    retryAfterMs: null,
    recoverable: true,
    recommendedAction: "none",
    url,
    httpStatus,
    googleService,
    officialApiAvailable,
  };
}

export function planAccessRecovery(
  restriction: DetectedRestriction,
  context: {
    attemptNumber: number;
    maxRateLimitRetries?: number;
    query?: string;
    alreadyTriedApi?: boolean;
  }
): RecoveryPlan {
  const maxRetries = context.maxRateLimitRetries ?? MAX_API_RETRIES;

  if (restriction.kind === "google_embedded_auth_blocked") {
    return {
      action: "google_oauth_handoff",
      reason: restriction.message,
      googleService: restriction.googleService,
    };
  }

  if (restriction.kind === "rate_limited") {
    if (context.attemptNumber < maxRetries) {
      return {
        action: "retry_with_backoff",
        waitMs: Math.min(
          Math.max(restriction.retryAfterMs ?? 2_000 * 2 ** context.attemptNumber, MIN_RETRY_WAIT_MS),
          MAX_RETRY_WAIT_MS
        ),
        reason: `Respecting server rate limit — retrying after ${Math.round(
          (restriction.retryAfterMs ?? 2_000) / 1000
        )}s backoff.`,
      };
    }
    if (!context.alreadyTriedApi && restriction.officialApiAvailable) {
      const adapter = findOfficialApiAdapter(restriction.url);
      if (adapter) {
        try {
          const endpoints = adapter.buildEndpoints(new URL(restriction.url), context.query);
          if (endpoints.length > 0) {
            return {
              action: "switch_to_official_api",
              reason: `HTML page remained rate-limited; switching legitimately to ${adapter.name}.`,
              apiEndpoints: endpoints,
              adapterId: adapter.id,
            };
          }
        } catch {
          // Ignore malformed URL
        }
      }
    }
    return {
      action: "report_unsupported",
      reason: "Rate limit persisted after bounded Retry-After retries. Stopping politely without aggressive retries.",
    };
  }

  if (
    (restriction.kind === "bot_protection" ||
      restriction.kind === "http_blocked" ||
      restriction.kind === "captcha") &&
    !context.alreadyTriedApi &&
    restriction.officialApiAvailable
  ) {
    const adapter = findOfficialApiAdapter(restriction.url);
    if (adapter) {
      try {
        const endpoints = adapter.buildEndpoints(new URL(restriction.url), context.query);
        if (endpoints.length > 0) {
          return {
            action: "switch_to_official_api",
            reason: `${restriction.message} Switching to official read-only API (${adapter.name}).`,
            apiEndpoints: endpoints,
            adapterId: adapter.id,
          };
        }
      } catch {
        // Ignore malformed URL
      }
    }
  }

  if (
    restriction.kind === "captcha" ||
    restriction.kind === "mfa" ||
    restriction.kind === "login_required" ||
    restriction.kind === "bot_protection"
  ) {
    return {
      action: "human_takeover",
      reason: restriction.message,
    };
  }

  return {
    action: "report_unsupported",
    reason: restriction.message || "Website access is not currently supported or was blocked.",
  };
}

async function readResponseWithCap(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) {
    return (await resp.text()).slice(0, maxBytes);
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let total = 0;
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        const sliceLen = value.byteLength - (total - maxBytes);
        if (sliceLen > 0) {
          out += decoder.decode(value.subarray(0, sliceLen), { stream: false });
        }
        await reader.cancel().catch(() => {});
        break;
      }
      out += decoder.decode(value, { stream: true });
    }
  }
  out += decoder.decode();
  return out;
}

export async function fetchOfficialApi(
  targetUrl: string,
  options?: {
    adapterId?: string | null;
    timeoutMs?: number;
    maxRetries?: number;
    blockPrivateNetworks?: boolean;
    allowLocalTestHost?: boolean; // Strictly for unit tests against loopback ephemeral server
    allowedHosts?: string[];
    sleepFn?: (ms: number) => Promise<void>;
  }
): Promise<OfficialApiFetchResult> {
  const timeoutMs = Math.min(Math.max(options?.timeoutMs ?? 12_000, 2_000), 25_000);
  const maxRetries = Math.min(Math.max(options?.maxRetries ?? MAX_API_RETRIES, 0), 3);
  const sleep = options?.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let currentUrl = String(targetUrl || "").trim();
  let attempts = 0;
  let rateLimited = false;
  let lastRetryAfterMs: number | null = null;

  const isHostAllowed = (urlStr: string): boolean => {
    if (options?.allowLocalTestHost) {
      try {
        const u = new URL(urlStr);
        if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return true;
      } catch {
        return false;
      }
    }
    if (Array.isArray(options?.allowedHosts) && options.allowedHosts.length > 0) {
      try {
        const h = new URL(urlStr).hostname.toLowerCase();
        return options.allowedHosts.some((p) => hostMatches(h, p));
      } catch {
        return false;
      }
    }
    return isAllowlistedOfficialApiHost(urlStr);
  };

  for (let retry = 0; retry <= maxRetries; retry++) {
    attempts += 1;

    if (!options?.allowLocalTestHost) {
      const safety = await validateNavigationUrl(currentUrl, {
        blockPrivateNetworks: options?.blockPrivateNetworks ?? true,
        allowLocalDemo: false,
      });
      if (!safety.allowed) {
        return {
          ok: false,
          status: null,
          finalUrl: currentUrl,
          contentType: "",
          data: null,
          textExcerpt: "",
          attempts,
          rateLimited,
          retryAfterMs: lastRetryAfterMs,
          restriction: detectAccessRestriction({ url: currentUrl, errorMessage: safety.reason }),
          error: safety.reason || "Blocked URL.",
        };
      }
      currentUrl = safety.normalizedUrl || currentUrl;
    }

    if (!isHostAllowed(currentUrl)) {
      const msg = `Host is not in Z-Operator's official public API allowlist: ${currentUrl}`;
      return {
        ok: false,
        status: null,
        finalUrl: currentUrl,
        contentType: "",
        data: null,
        textExcerpt: "",
        attempts,
        rateLimited,
        retryAfterMs: lastRetryAfterMs,
        restriction: {
          kind: "unsupported_site",
          message: msg,
          retryAfterMs: null,
          recoverable: false,
          recommendedAction: "report_unsupported",
          url: currentUrl,
          httpStatus: null,
          googleService: matchGoogleService(currentUrl),
          officialApiAvailable: false,
        },
        error: msg,
      };
    }

    let hops = 0;
    let resp: Response | null = null;
    try {
      while (hops <= MAX_REDIRECT_HOPS) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          resp = await fetch(currentUrl, {
            method: "GET",
            redirect: "manual",
            headers: {
              Accept: "application/json, application/atom+xml, text/plain;q=0.9",
              "User-Agent": HONEST_USER_AGENT,
            },
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get("location");
          if (!loc) break;
          hops += 1;
          const nextUrl = new URL(loc, currentUrl).toString();
          if (!options?.allowLocalTestHost) {
            const nextSafety = await validateNavigationUrl(nextUrl, {
              blockPrivateNetworks: options?.blockPrivateNetworks ?? true,
              allowLocalDemo: false,
            });
            if (!nextSafety.allowed || !isHostAllowed(nextSafety.normalizedUrl || nextUrl)) {
              return {
                ok: false,
                status: resp.status,
                finalUrl: nextUrl,
                contentType: "",
                data: null,
                textExcerpt: "",
                attempts,
                rateLimited,
                retryAfterMs: lastRetryAfterMs,
                restriction: null,
                error: "Official API redirect target failed security or allowlist validation.",
              };
            }
            currentUrl = nextSafety.normalizedUrl || nextUrl;
          } else {
            currentUrl = nextUrl;
          }
          continue;
        }
        break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (retry < maxRetries) {
        await sleep(Math.min(1000 * 2 ** retry, 5000));
        continue;
      }
      return {
        ok: false,
        status: null,
        finalUrl: currentUrl,
        contentType: "",
        data: null,
        textExcerpt: "",
        attempts,
        rateLimited,
        retryAfterMs: lastRetryAfterMs,
        restriction: detectAccessRestriction({ url: currentUrl, errorMessage: msg }),
        error: msg,
      };
    }

    if (!resp) {
      return {
        ok: false,
        status: null,
        finalUrl: currentUrl,
        contentType: "",
        data: null,
        textExcerpt: "",
        attempts,
        rateLimited,
        retryAfterMs: lastRetryAfterMs,
        restriction: null,
        error: "No response received from official API.",
      };
    }

    const contentType = resp.headers.get("content-type") || "";
    const retryAfterHeader = resp.headers.get("retry-after");
    const parsedRetryAfter = parseRetryAfterMs(retryAfterHeader);

    if (resp.status === 429 || (resp.status === 503 && retry < maxRetries)) {
      rateLimited = true;
      lastRetryAfterMs = parsedRetryAfter ?? Math.min(1000 * 2 ** retry, 10_000);
      if (retry < maxRetries) {
        await sleep(lastRetryAfterMs);
        continue;
      }
      const restriction = detectAccessRestriction({
        url: currentUrl,
        httpStatus: resp.status,
        retryAfterHeader,
      });
      return {
        ok: false,
        status: resp.status,
        finalUrl: currentUrl,
        contentType,
        data: null,
        textExcerpt: "",
        attempts,
        rateLimited,
        retryAfterMs: lastRetryAfterMs,
        restriction,
        error: restriction.message,
      };
    }

    const rawText = await readResponseWithCap(resp, MAX_API_RESPONSE_BYTES);
    if (!resp.ok) {
      const restriction = detectAccessRestriction({
        url: currentUrl,
        httpStatus: resp.status,
        retryAfterHeader,
        visibleText: rawText.slice(0, 800),
      });
      return {
        ok: false,
        status: resp.status,
        finalUrl: currentUrl,
        contentType,
        data: null,
        textExcerpt: rawText.slice(0, 800),
        attempts,
        rateLimited,
        retryAfterMs: lastRetryAfterMs,
        restriction,
        error: restriction.message || `Official API returned HTTP ${resp.status}.`,
      };
    }

    let parsedData: unknown = rawText;
    if (contentType.includes("json") || /^\s*[{[]/.test(rawText)) {
      try {
        parsedData = JSON.parse(rawText);
      } catch {
        parsedData = rawText;
      }
    }

    const adapter =
      (options?.adapterId
        ? OFFICIAL_API_ADAPTERS.find((a) => a.id === options.adapterId)
        : null) || findOfficialApiAdapter(currentUrl);
    const summary = adapter ? adapter.summarize(parsedData, currentUrl) : null;

    return {
      ok: true,
      status: resp.status,
      finalUrl: currentUrl,
      contentType,
      data: parsedData,
      textExcerpt: rawText.slice(0, 2400),
      attempts,
      rateLimited,
      retryAfterMs: lastRetryAfterMs,
      restriction: null,
      error: null,
      adapterId: adapter?.id || null,
      summary,
    };
  }

  return {
    ok: false,
    status: null,
    finalUrl: currentUrl,
    contentType: "",
    data: null,
    textExcerpt: "",
    attempts,
    rateLimited,
    retryAfterMs: lastRetryAfterMs,
    restriction: null,
    error: "Official API retries exhausted.",
  };
}

export function getAccessCapabilities() {
  return {
    methods: [
      {
        id: "playwright",
        name: "Playwright + Chromium Automation",
        status: "active",
        description:
          "Real headless Chromium browser for dynamic JS websites, e-commerce flows, forms, search, and verified DOM extraction.",
      },
      {
        id: "official_api",
        name: "Official Public REST / JSON APIs",
        status: "active",
        description:
          "Preferred structured read-only access for supported public services with Retry-After rate-limit handling and strict URL allowlisting.",
      },
      {
        id: "oauth_api",
        name: "Google OAuth & Normal-Browser Handoff",
        status: "handoff_ready",
        description:
          "Detects Google services and embedded Chromium sign-in rejections immediately, stops retrying, and hands off to normal-browser Google OAuth (separate from Gemini API key). Direct Workspace API reads (Gmail/Drive/Docs/Sheets) require enabling Workspace OAuth scopes first.",
      },
      {
        id: "human_takeover",
        name: "Human Takeover & Approval Gate",
        status: "active",
        description:
          "Pauses cleanly for CAPTCHAs, MFA/OTP, logins, and critical actions (payments, checkout, account deletion), logs approvals with timestamps, and resumes from the live page.",
      },
    ],
    official_api_adapters: OFFICIAL_API_ADAPTERS.map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description,
      match_hosts: a.matchHosts,
      api_hosts: a.apiHosts,
    })),
    google_services: GOOGLE_SERVICES.map((s) => ({
      id: s.id,
      name: s.name,
      hosts: s.hosts,
      official_api_base: s.officialApiBase,
      recommended_scopes: s.recommendedScopes,
      requires_workspace_oauth: s.requiresWorkspaceOAuth,
      interactive_web_app_only: s.isInteractiveWebAppOnly,
      workspace_scopes_configured: false,
      handoff_note: s.handoffNote,
    })),
    unsupported_and_prohibited: [
      "Bypassing CAPTCHAs, Turnstile, MFA/OTP, or paywalls",
      "Spoofing browser fingerprints, TLS signatures, or User-Agent headers",
      "Embedding Google account sign-in or transferring Google passwords/cookies",
      "Accessing private, loopback, or cloud metadata IP addresses",
      "Automated login for services without official API or user takeover",
    ],
  };
}
