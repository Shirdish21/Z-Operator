import React, { useEffect, useState } from "react";
import { Plus, Trash2, Radio, Globe, ShieldCheck } from "lucide-react";
import GlowCard from "../components/GlowCard.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import { apiFetch } from "../api.js";

export default function IntegrationsView({ onIntegrationSaved, onIntegrationDeleted }) {
  const [items, setItems] = useState([]);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [description, setDescription] = useState("");
  const [authType, setAuthType] = useState("none");
  const [authNotes, setAuthNotes] = useState("");
  const [checkingId, setCheckingId] = useState(null);
  const [error, setError] = useState("");
  const [probeUrl, setProbeUrl] = useState("");
  const [probeResult, setProbeResult] = useState(null);
  const [probing, setProbing] = useState(false);
  const [capabilities, setCapabilities] = useState(null);
  const [googleOAuth, setGoogleOAuth] = useState(null);
  const [authHandoff, setAuthHandoff] = useState(null);
  const [selectedScopes, setSelectedScopes] = useState([
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/documents.readonly",
    "https://www.googleapis.com/auth/spreadsheets.readonly",
    "https://www.googleapis.com/auth/calendar.readonly",
  ]);
  const [fallbackAuthUrl, setFallbackAuthUrl] = useState("");
  const [oauthPolling, setOauthPolling] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthMsg, setOauthMsg] = useState("");
  const [oauthVerifyNote, setOauthVerifyNote] = useState("");

  const load = async () => {
    try {
      const [list, caps, oauth, handoff] = await Promise.all([
        apiFetch("/api/integrations"),
        apiFetch("/api/access/capabilities").catch(() => null),
        apiFetch("/api/google-oauth/status").catch(() => null),
        apiFetch("/api/auth-handoff/status").catch(() => null),
      ]);
      setItems(list || []);
      if (caps) setCapabilities(caps);
      if (oauth) setGoogleOAuth(oauth);
      if (handoff) setAuthHandoff(handoff);
    } catch (err) {
      setError(err.message || "Failed to load integrations.");
    }
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!oauthPolling) return undefined;
    let attempts = 0;
    const timer = setInterval(async () => {
      attempts += 1;
      try {
        const oauth = await apiFetch("/api/google-oauth/status");
        setGoogleOAuth(oauth);
        if (oauth?.connected && oauth?.connection_state === "connected") {
          setOauthPolling(false);
          setFallbackAuthUrl("");
          setOauthMsg(`Connected${oauth.email ? ` as ${oauth.email}` : ""}.`);
        } else if (attempts >= 30) {
          setOauthPolling(false);
        }
      } catch {
        if (attempts >= 30) setOauthPolling(false);
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [oauthPolling]);

  const toggleScope = (scope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  };

  const getConnectionBadgeStyle = (state) => {
    if (state === "connected") return "border-emerald-500/40 bg-emerald-500/15 text-emerald-200";
    if (state === "insufficient_permissions" || state === "expired")
      return "border-amber-500/40 bg-amber-500/15 text-amber-200";
    if (state === "revoked" || state === "config_missing")
      return "border-rose-500/40 bg-rose-500/15 text-rose-200";
    return "border-[#525252]/60 bg-[#171717] text-[#A3A3A3]";
  };

  const handleClassify = async (e) => {
    e.preventDefault();
    if (!probeUrl.trim()) return;
    setProbing(true);
    setProbeResult(null);
    setError("");
    try {
      const res = await apiFetch("/api/access/classify", {
        method: "POST",
        body: { url: probeUrl.trim() },
      });
      setProbeResult(res);
    } catch (err) {
      setError(err.message || "Failed to classify URL access method.");
    } finally {
      setProbing(false);
    }
  };

  const handleAdd = async (e) => {
    e.preventDefault();
    setError("");
    try {
      const created = await apiFetch("/api/integrations", {
        method: "POST",
        body: {
          name: name.trim(),
          base_url: baseUrl.trim(),
          description: description.trim(),
          auth_type: authType,
          auth_notes: authNotes.trim(),
        },
      });
      if (created && typeof onIntegrationSaved === "function") {
        void onIntegrationSaved(created);
      }
      setName("");
      setBaseUrl("");
      setDescription("");
      setAuthNotes("");
      await load();
    } catch (err) {
      setError(err.message || "Failed to save integration.");
    }
  };

  const handleCheck = async (id) => {
    setCheckingId(id);
    setError("");
    try {
      const res = await apiFetch(`/api/integrations/${encodeURIComponent(id)}/check`, {
        method: "POST",
      });
      if (res?.integration && typeof onIntegrationSaved === "function") {
        void onIntegrationSaved(res.integration);
      }
      await load();
    } catch (err) {
      setError(err.message || "Reachability check failed.");
      await load();
    } finally {
      setCheckingId(null);
    }
  };

  const handleDelete = async (id) => {
    try {
      await apiFetch(`/api/integrations/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (typeof onIntegrationDeleted === "function") {
        void onIntegrationDeleted(id);
      }
      await load();
    } catch (err) {
      setError(err.message || "Failed to delete integration.");
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-white">Integrations</h2>
        <p className="text-xs text-[#A3A3A3]">
          Manage official Google Workspace API OAuth separately from third-party website Google sign-in handoff and Z-Operator app login.
        </p>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 px-4 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* SECTION 1: Google Workspace API (Official OAuth 2.0 + PKCE) */}
      {googleOAuth && (
        <GlowCard className="p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-white">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              Google Workspace API (Official OAuth 2.0 + PKCE)
            </h3>
            <span
              className={`rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase ${getConnectionBadgeStyle(
                googleOAuth.connection_state || (googleOAuth.connected ? "connected" : "disconnected")
              )}`}
            >
              {(googleOAuth.connection_state || (googleOAuth.connected ? "connected" : "disconnected")).replace(/_/g, " ")}
              {googleOAuth.email ? ` • ${googleOAuth.email}` : ""}
            </span>
          </div>

          <p className="text-[11px] text-[#A3A3A3] leading-relaxed">
            {googleOAuth.note ||
              "Authorizes Gmail, Drive, Docs, Sheets, and Calendar through your normal system browser using Authorization Code + PKCE (S256). Tokens are stored locally with AES-256-GCM encryption and never exposed to Playwright pages, Firebase Auth, or Gemini."}
          </p>

          {!googleOAuth.system_browser_oauth_supported && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-950/20 px-3 py-2 text-[11px] text-amber-200">
              Loopback desktop OAuth (127.0.0.1) is only supported in Local Windows mode. In hosted Cloud mode, connect locally on Windows to authorize direct Workspace API access.
            </div>
          )}

          {googleOAuth.system_browser_oauth_supported && googleOAuth.oauth_config_error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 px-3 py-2 text-[11px] text-rose-200">
              Configuration needed: {googleOAuth.oauth_config_error}
              {googleOAuth.redirect_uri && (
                <div className="mt-1 font-mono text-[10px] text-rose-100">
                  Redirect URI: {googleOAuth.redirect_uri}
                </div>
              )}
            </div>
          )}

          {Array.isArray(googleOAuth.services) && googleOAuth.services.length > 0 && (
            <div className="grid gap-2 sm:grid-cols-2">
              {googleOAuth.services.map((svc) => (
                <div
                  key={svc.id}
                  className="rounded-xl border border-[#525252]/50 bg-[#000000]/50 px-3 py-2.5 text-[11px] space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">{svc.name}</span>
                    <span
                      className={`font-mono text-[10px] uppercase ${
                        svc.connected ? "text-emerald-300" : "text-[#A3A3A3]"
                      }`}
                    >
                      {svc.connected ? "Authorized" : "Not Granted"}
                    </span>
                  </div>
                  <p className="text-[10px] text-[#A3A3A3]">{svc.description}</p>
                  <div className="space-y-1 pt-0.5">
                    {[...(svc.default_scopes || []), ...(svc.optional_scopes || [])].map((scope) => (
                      <label
                        key={scope}
                        className="flex items-center gap-2 text-[10px] text-[#D4D4D4] cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={selectedScopes.includes(scope)}
                          onChange={() => toggleScope(scope)}
                          className="accent-blue-500"
                        />
                        <span>{svc.scope_labels?.[scope] || scope}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {googleOAuth.connected && googleOAuth.scopes?.length > 0 && (
            <p className="font-mono text-[10px] text-[#A3A3A3] break-all">
              Granted scopes: {googleOAuth.scopes.join(", ")}
              {googleOAuth.expires_at ? ` · Expires: ${new Date(googleOAuth.expires_at).toLocaleString()}` : ""}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {googleOAuth.system_browser_oauth_supported &&
              googleOAuth.configured &&
              googleOAuth.encryption_key_configured !== false && (
                <button
                  type="button"
                  disabled={oauthBusy || selectedScopes.length === 0}
                  onClick={async () => {
                    setOauthBusy(true);
                    setOauthMsg("");
                    setOauthVerifyNote("");
                    setFallbackAuthUrl("");
                    setError("");
                    try {
                      const res = await apiFetch("/api/google-oauth/start", {
                        method: "POST",
                        body: { scopes: selectedScopes, open_in_system_browser: true },
                      });
                      setOauthPolling(true);
                      if (res?.authorization_url) setFallbackAuthUrl(res.authorization_url);
                      setOauthMsg(
                        res?.opened_in_system_browser
                          ? "Opened Google consent in your system browser. Waiting for callback..."
                          : "OAuth link ready. Open the authorization URL below in your normal browser."
                      );
                    } catch (err) {
                      setError(err.message || "Could not start Google Workspace OAuth.");
                    } finally {
                      setOauthBusy(false);
                    }
                  }}
                  className="btn-primary !px-3.5 !py-1.5 text-xs disabled:opacity-50"
                >
                  {googleOAuth.connected ? "Reconnect / Update Scopes" : "Connect Google Workspace"}
                </button>
              )}

            {googleOAuth.connected && (
              <button
                type="button"
                disabled={oauthBusy}
                onClick={async () => {
                  setOauthBusy(true);
                  setError("");
                  setOauthVerifyNote("");
                  try {
                    const res = await apiFetch("/api/google-oauth/verify");
                    setOauthVerifyNote(`${String(res?.state || "unknown").toUpperCase()}: ${res?.message || ""}`);
                    await load();
                  } catch (err) {
                    setError(err.message || "Verification check failed.");
                  } finally {
                    setOauthBusy(false);
                  }
                }}
                className="btn-secondary !px-3 !py-1.5 text-xs disabled:opacity-50"
              >
                Verify Connection
              </button>
            )}

            {googleOAuth.connected && googleOAuth.has_refresh_token && (
              <button
                type="button"
                disabled={oauthBusy}
                onClick={async () => {
                  setOauthBusy(true);
                  setError("");
                  try {
                    const res = await apiFetch("/api/google-oauth/refresh", { method: "POST" });
                    if (res?.status) setGoogleOAuth(res.status);
                    setOauthMsg("Google OAuth access token refreshed.");
                  } catch (err) {
                    setError(err.message || "Token refresh failed.");
                  } finally {
                    setOauthBusy(false);
                  }
                }}
                className="btn-secondary !px-3 !py-1.5 text-xs disabled:opacity-50"
              >
                Refresh Token
              </button>
            )}

            {googleOAuth.connected && (
              <button
                type="button"
                disabled={oauthBusy}
                onClick={async () => {
                  setOauthBusy(true);
                  setError("");
                  setOauthVerifyNote("");
                  try {
                    const res = await apiFetch("/api/google-oauth/revoke", { method: "POST" });
                    if (res?.status) setGoogleOAuth(res.status);
                    setOauthMsg("Google Workspace disconnected and local encrypted tokens deleted.");
                  } catch (err) {
                    setError(err.message || "Failed to revoke Google OAuth.");
                  } finally {
                    setOauthBusy(false);
                  }
                }}
                className="btn-destructive !px-3 !py-1.5 text-xs disabled:opacity-50"
              >
                Disconnect
              </button>
            )}
          </div>

          {fallbackAuthUrl && (
            <div className="rounded-xl border border-[#525252]/50 bg-[#000000]/60 px-3 py-2 text-[10px] text-[#A3A3A3] break-all">
              Fallback authorization URL:{" "}
              <a
                href={fallbackAuthUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-400 underline"
              >
                Open Google Consent Page
              </a>
            </div>
          )}
          {oauthPolling && (
            <p className="text-[11px] text-blue-300">Listening for local OAuth callback...</p>
          )}
          {oauthMsg && <p className="text-[11px] text-emerald-300">{oauthMsg}</p>}
          {oauthVerifyNote && (
            <p className="text-[11px] text-[#D4D4D4]">{oauthVerifyNote}</p>
          )}
        </GlowCard>
      )}

      {/* SECTION 2: Third-Party "Continue with Google" Sign-In Handoff */}
      {authHandoff && (
        <GlowCard className="p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-white">
              <Globe className="h-4 w-4 text-amber-400" />
              Third-Party Google Sign-In (Manual Local Edge Handoff)
            </h3>
            <span
              className={`rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase ${
                authHandoff.persistent_browser_connected
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                  : "border-[#525252]/60 bg-[#171717] text-[#A3A3A3]"
              }`}
            >
              {authHandoff.persistent_browser_connected
                ? `Edge Ready (${authHandoff.persistent_browser_ownership || "persistent"})`
                : "No Persistent Edge Session"}
            </span>
          </div>
          <p className="text-[11px] text-[#A3A3A3] leading-relaxed">
            Completely separate from Z-Operator Firebase login and Google Workspace API OAuth. When a third-party website redirects to &ldquo;Continue with Google&rdquo;, Z-Operator pauses and hands off your dedicated persistent local Microsoft Edge window so you can sign in manually, then verifies session state when you click Return Control.
          </p>
          <div className="flex flex-wrap gap-3 font-mono text-[10px] text-[#A3A3A3]">
            <span>Mode: {authHandoff.execution_mode}</span>
            <span>Loopback CDP: {authHandoff.local_edge_cdp_enabled ? authHandoff.local_edge_cdp_url : "Disabled"}</span>
          </div>
          {Array.isArray(authHandoff.active_handoffs) && authHandoff.active_handoffs.length > 0 ? (
            <div className="space-y-2">
              {authHandoff.active_handoffs.map((h) => (
                <div
                  key={h.task_id}
                  className="rounded-xl border border-amber-500/35 bg-amber-950/20 px-3.5 py-2.5 text-[11px] space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-white">{h.short_title}</span>
                    <span className="rounded border border-amber-500/40 px-1.5 py-0.5 font-mono text-[10px] uppercase text-amber-200">
                      {h.auth_handoff?.status || h.obstacle_kind || h.task_status}
                    </span>
                  </div>
                  {h.auth_handoff?.originating_host && (
                    <p className="font-mono text-[10px] text-amber-100">
                      Target site: {h.auth_handoff.originating_host}
                    </p>
                  )}
                  <p className="text-[#D4D4D4]">
                    {h.auth_handoff?.reason || "Open Browser Sessions to complete manual sign-in, then click Return Control."}
                  </p>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-[#737373]">No active third-party Google sign-in handoffs right now.</p>
          )}
        </GlowCard>
      )}

      <GlowCard className="p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-white">
            <ShieldCheck className="h-4 w-4 text-[#3B82F6]" />
            Universal Website Access Check
          </h3>
          {capabilities && (
            <span className="font-mono text-[10px] text-[#A3A3A3]">
              {capabilities.official_api_adapters?.length || 0} official public APIs ·{" "}
              {capabilities.google_services?.length || 0} Google handoff rules
            </span>
          )}
        </div>
        <form onSubmit={handleClassify} className="flex flex-wrap items-center gap-2">
          <input
            value={probeUrl}
            onChange={(e) => setProbeUrl(e.target.value)}
            placeholder="https://en.wikipedia.org/wiki/Playwright or https://mail.google.com"
            className="min-w-0 flex-1 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
          />
          <button
            type="submit"
            disabled={probing || !probeUrl.trim()}
            className="btn-primary !px-4 !py-2 text-xs whitespace-nowrap disabled:opacity-50"
          >
            {probing ? "Checking..." : "Check Strategy"}
          </button>
        </form>
        {probeResult && (
          <div className="rounded-xl border border-[#525252]/50 bg-[#000000]/55 px-3.5 py-2.5 text-xs space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-md border border-blue-500/40 bg-blue-500/10 px-2 py-0.5 font-mono text-[10px] uppercase text-blue-300">
                {probeResult.method}
              </span>
              {probeResult.officialApiAdapter && (
                <span className="font-mono text-[11px] text-emerald-300">
                  {probeResult.officialApiAdapter.name}
                </span>
              )}
              {probeResult.googleService && (
                <span className="font-mono text-[11px] text-amber-300">
                  {probeResult.googleService.name} (normal-browser OAuth)
                </span>
              )}
            </div>
            <p className="text-[#A3A3A3]">{probeResult.reason}</p>
            {probeResult.unsupportedReason && (
              <p className="text-rose-300">{probeResult.unsupportedReason}</p>
            )}
          </div>
        )}
      </GlowCard>

      <GlowCard className="p-5">
        <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-white">
          Add Target Site
        </h3>
        <form onSubmit={handleAdd} className="grid gap-3 sm:grid-cols-2">
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name (e.g., Quotes Sandbox)"
            className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
          />
          <input
            required
            type="url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://quotes.toscrape.com"
            className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 font-mono text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
          />
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Short description..."
            className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
          />
          <select
            value={authType}
            onChange={(e) => setAuthType(e.target.value)}
            className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 text-xs text-white outline-none focus:border-[#3B82F6]"
          >
            <option value="none" className="bg-[#262626] text-white">No Auth</option>
            <option value="manual_session" className="bg-[#262626] text-white">Manual Takeover Sign-in</option>
            <option value="form_login" className="bg-[#262626] text-white">Form Login</option>
            <option value="header_token" className="bg-[#262626] text-white">Header Token</option>
          </select>
          <input
            value={authNotes}
            onChange={(e) => setAuthNotes(e.target.value)}
            placeholder="Operational notes (do not store raw credentials)"
            className="sm:col-span-2 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
          />
          <div className="sm:col-span-2 flex justify-end">
            <button
              type="submit"
              className="btn-primary !px-4 !py-2 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              Save Integration
            </button>
          </div>
        </form>
      </GlowCard>

      <div className="grid gap-4 md:grid-cols-2">
        {items.map((item) => (
          <GlowCard key={item.id} className="p-4 space-y-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h4 className="truncate text-sm font-semibold text-white">{item.name}</h4>
                <p className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-[11px] text-blue-400">
                  <Globe className="h-3 w-3 shrink-0" />
                  {item.base_url}
                </p>
              </div>
              <StatusBadge status={item.status} />
            </div>
            {item.description && <p className="text-xs text-[#A3A3A3]">{item.description}</p>}
            <div className="flex items-center justify-between border-t border-[#525252]/40 pt-2.5 text-[11px] text-[#A3A3A3]">
              <span>Auth: {item.auth_type.replace(/_/g, " ")}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={checkingId === item.id}
                  onClick={() => handleCheck(item.id)}
                  className="btn-secondary !px-2.5 !py-1 text-[11px] disabled:opacity-50"
                >
                  <Radio className="h-3 w-3" />
                  {checkingId === item.id ? "Checking..." : "Check"}
                </button>
                <button
                  type="button"
                  onClick={() => handleDelete(item.id)}
                  className="rounded-xl border border-[#525252]/60 bg-[#000000]/60 p-1.5 text-[#A3A3A3] transition hover:border-rose-500/40 hover:text-rose-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </GlowCard>
        ))}
      </div>
    </div>
  );
}
