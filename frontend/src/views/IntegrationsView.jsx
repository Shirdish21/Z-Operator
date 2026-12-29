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
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthMsg, setOauthMsg] = useState("");

  const load = async () => {
    try {
      const [list, caps, oauth] = await Promise.all([
        apiFetch("/api/integrations"),
        apiFetch("/api/access/capabilities").catch(() => null),
        apiFetch("/api/google-oauth/status").catch(() => null),
      ]);
      setItems(list || []);
      if (caps) setCapabilities(caps);
      if (oauth) setGoogleOAuth(oauth);
    } catch (err) {
      setError(err.message || "Failed to load integrations.");
    }
  };

  useEffect(() => {
    load();
  }, []);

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
          Register reusable target websites and verify HTTP reachability through SSRF-protected server checks. Never store raw passwords or secrets in notes.
        </p>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 px-4 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      {googleOAuth && (
        <GlowCard className="p-5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-white">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              Google Account (Official System-Browser OAuth)
            </h3>
            <span
              className={`rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase ${
                googleOAuth.connected
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                  : "border-[#525252]/60 bg-[#171717] text-[#A3A3A3]"
              }`}
            >
              {googleOAuth.connected ? `Connected${googleOAuth.email ? ` • ${googleOAuth.email}` : ""}` : "Not Connected"}
            </span>
          </div>
          <p className="text-[11px] text-[#A3A3A3]">
            {googleOAuth.note ||
              "Uses Authorization Code + PKCE in your normal system browser. Tokens are encrypted at rest and never exposed to Playwright pages or Gemini."}
          </p>
          {googleOAuth.connected && googleOAuth.scopes?.length > 0 && (
            <p className="font-mono text-[10px] text-[#A3A3A3]">
              Scopes: {googleOAuth.scopes.join(", ")}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {googleOAuth.system_browser_oauth_supported && googleOAuth.configured && (
              <button
                type="button"
                disabled={oauthBusy}
                onClick={async () => {
                  setOauthBusy(true);
                  setOauthMsg("");
                  setError("");
                  try {
                    const res = await apiFetch("/api/google-oauth/start", { method: "POST", body: {} });
                    setOauthMsg(
                      res?.opened_in_system_browser
                        ? "Opened Google sign-in in your normal system browser. Complete approval there, then refresh."
                        : "OAuth request prepared. Open the authorization URL in your normal browser."
                    );
                  } catch (err) {
                    setError(err.message || "Could not start Google OAuth.");
                  } finally {
                    setOauthBusy(false);
                  }
                }}
                className="btn-primary !px-3.5 !py-1.5 text-xs disabled:opacity-50"
              >
                {googleOAuth.connected ? "Reconnect Google" : "Connect Google (System Browser)"}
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
                    setOauthMsg("Google OAuth token refreshed.");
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
                  try {
                    const res = await apiFetch("/api/google-oauth/revoke", { method: "POST" });
                    if (res?.status) setGoogleOAuth(res.status);
                    setOauthMsg("Google OAuth disconnected and local tokens deleted.");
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
          {oauthMsg && <p className="text-[11px] text-emerald-300">{oauthMsg}</p>}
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
