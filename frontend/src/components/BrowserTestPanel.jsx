import React, { useState } from "react";

function StatusBadge({ ok, label }) {
  const cls = ok
    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
    : "border-rose-500/40 bg-rose-500/15 text-rose-300";
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${cls}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${ok ? "bg-emerald-400" : "bg-rose-400"}`} />
      {label}
    </span>
  );
}

export default function BrowserTestPanel() {
  // Kept strictly in component memory; never persisted to localStorage or config.
  const [token, setToken] = useState("");
  const [running, setRunning] = useState(false);
  const [httpStatus, setHttpStatus] = useState(null);
  const [result, setResult] = useState(null);
  const [networkError, setNetworkError] = useState(null);

  const handleRun = async (e) => {
    e.preventDefault();
    if (!token.trim() || running) return;
    setRunning(true);
    setHttpStatus(null);
    setResult(null);
    setNetworkError(null);

    try {
      const res = await fetch("/api/diagnostics/browser", {
        method: "POST",
        headers: {
          "x-browser-test-token": token.trim(),
        },
      });
      setHttpStatus(res.status);
      const text = await res.text();
      try {
        setResult(JSON.parse(text));
      } catch {
        setNetworkError(`Non-JSON response (HTTP ${res.status}): ${text.slice(0, 400)}`);
      }
    } catch (err) {
      setNetworkError(err?.message || "Network error while calling diagnostic endpoint.");
    } finally {
      setRunning(false);
    }
  };

  const checks = result
    ? [
        { label: "Overall Success", value: result.success },
        { label: "Browser Launched", value: result.browserLaunched },
        { label: "Navigation (example.com)", value: result.navigationSuccessful },
        { label: "DOM Read", value: result.domReadSuccessful },
        { label: "Real Click & DOM Verification", value: result.clickSuccessful },
        { label: "PNG Screenshot Captured", value: result.screenshotSuccessful },
      ]
    : [];

  return (
    <div className="relative min-h-screen bg-[#000000] text-white">
      <div className="ambient-bg" />
      <div className="noise-overlay" />

      <div className="relative z-10 mx-auto flex max-w-3xl flex-col gap-6 p-6">
        <header className="flex items-center justify-between gap-4 border-b border-[#525252]/40 pb-4">
          <div>
            <h1 className="text-lg font-bold tracking-tight text-white">
              Chromium + Playwright Diagnostic
            </h1>
            <p className="text-xs text-[#A3A3A3]">
              Isolated real-browser feasibility probe (playwright-core + @sparticuz/chromium).
            </p>
          </div>
          <a
            href="/"
            className="btn-secondary !px-3 !py-1.5 text-xs"
          >
            Back to Console
          </a>
        </header>

        <form
          onSubmit={handleRun}
          className="rounded-2xl border border-[#525252]/40 bg-[#262626] p-5 shadow-xl shadow-black/40"
        >
          <label
            htmlFor="browser-test-token"
            className="mb-2 block text-xs font-semibold uppercase tracking-[0.12em] text-[#A3A3A3]"
          >
            BROWSER_TEST_TOKEN
          </label>
          <div className="flex flex-col gap-3 sm:flex-row">
            <input
              id="browser-test-token"
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Enter server diagnostic token..."
              className="flex-1 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2.5 text-sm text-white placeholder-[#A3A3A3] outline-none transition focus:border-[#3B82F6]"
            />
            <button
              type="submit"
              disabled={!token.trim() || running}
              className="btn-primary !px-5 !py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-40"
            >
              {running ? (
                <>
                  <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                  <span>Running Test...</span>
                </>
              ) : (
                <span>Run Browser Test</span>
              )}
            </button>
          </div>
          <p className="mt-2 text-[11px] text-[#A3A3A3]">
            Sent only in the <code className="text-white font-mono">x-browser-test-token</code> request header. Never saved to localStorage.
          </p>
        </form>

        {networkError && (
          <div className="rounded-2xl border border-rose-500/40 bg-rose-950/20 p-4 text-xs text-rose-300">
            <div className="mb-1 font-semibold text-rose-200">Request Error</div>
            <pre className="whitespace-pre-wrap break-words font-mono text-[11px]">
              {networkError}
            </pre>
          </div>
        )}

        {result && (
          <section className="space-y-5 rounded-2xl border border-[#525252]/40 bg-[#262626] p-5 shadow-xl shadow-black/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-white">Diagnostic Results</h2>
                <StatusBadge
                  ok={Boolean(result.success)}
                  label={result.success ? "PASSED" : "FAILED"}
                />
              </div>
              <div className="font-mono text-xs text-[#A3A3A3]">
                HTTP {httpStatus ?? "—"} · {result.elapsedMilliseconds ?? 0} ms
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {checks.map((item) => (
                <div
                  key={item.label}
                  className="flex items-center justify-between rounded-xl border border-[#525252]/40 bg-[#000000]/40 px-3.5 py-2.5 text-xs"
                >
                  <span className="text-[#A3A3A3]">{item.label}</span>
                  <span
                    className={`font-mono font-semibold ${
                      item.value ? "text-emerald-400" : "text-rose-400"
                    }`}
                  >
                    {String(Boolean(item.value))}
                  </span>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-2 rounded-xl border border-[#525252]/40 bg-[#000000]/40 p-3.5 text-xs sm:grid-cols-2">
              <div>
                <span className="text-[#A3A3A3]">browserVersion: </span>
                <span className="font-mono text-white">{result.browserVersion ?? "null"}</span>
              </div>
              <div>
                <span className="text-[#A3A3A3]">pageTitle: </span>
                <span className="font-mono text-white">{result.pageTitle ?? "null"}</span>
              </div>
            </div>

            {(result.errorStage || result.errorMessage) && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-950/20 p-4 text-xs text-rose-300">
                <div className="mb-1 font-semibold text-rose-200">
                  Error Stage:{" "}
                  <span className="font-mono text-rose-100">{result.errorStage ?? "unknown"}</span>
                </div>
                <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
                  {result.errorMessage ?? "No error message provided."}
                </pre>
              </div>
            )}

            {result.libraryDiagnostics && (
              <div className="space-y-2 rounded-xl border border-[#525252]/40 bg-[#000000]/40 p-3.5 text-xs">
                <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#A3A3A3]">
                  Shared Library Diagnostics
                </div>
                <div className="grid grid-cols-1 gap-1.5 font-mono text-[11px] text-white sm:grid-cols-2">
                  <div>
                    <span className="text-[#A3A3A3]">OS: </span>
                    {result.libraryDiagnostics.osPrettyName || result.libraryDiagnostics.platform} ({result.libraryDiagnostics.arch})
                  </div>
                  <div>
                    <span className="text-[#A3A3A3]">al2023 extracted: </span>
                    <span className={result.libraryDiagnostics.al2023Extracted ? "text-emerald-400" : "text-rose-400"}>
                      {String(result.libraryDiagnostics.al2023Extracted)}
                    </span>
                  </div>
                  <div className="sm:col-span-2 break-all">
                    <span className="text-[#A3A3A3]">LD_LIBRARY_PATH: </span>
                    {result.libraryDiagnostics.ldLibraryPathConfigured || "<empty>"}
                  </div>
                  <div className="sm:col-span-2">
                    <span className="text-[#A3A3A3]">Fallback libs staged: </span>
                    {result.libraryDiagnostics.fallbackLibsActivated?.length
                      ? result.libraryDiagnostics.fallbackLibsActivated.join(", ")
                      : "none (system libs present)"}
                  </div>
                  <div className="sm:col-span-2">
                    <span className="text-[#A3A3A3]">Missing via ldd: </span>
                    <span className={result.libraryDiagnostics.missingLibraries?.length ? "text-rose-400" : "text-emerald-400"}>
                      {result.libraryDiagnostics.missingLibraries?.length
                        ? result.libraryDiagnostics.missingLibraries.join(", ")
                        : result.libraryDiagnostics.lddAvailable
                          ? "none"
                          : "ldd unavailable"}
                    </span>
                  </div>
                </div>
                {result.libraryDiagnostics.resolvedKeyLibraries?.length > 0 && (
                  <details className="pt-1 text-[11px] text-[#A3A3A3]">
                    <summary className="cursor-pointer select-none hover:text-white">
                      Resolved key libraries ({result.libraryDiagnostics.resolvedKeyLibraries.length})
                    </summary>
                    <ul className="mt-1.5 space-y-0.5 font-mono text-[10.5px] text-[#A3A3A3]">
                      {result.libraryDiagnostics.resolvedKeyLibraries.map((lib) => (
                        <li key={lib.name} className="break-all">
                          {lib.name} → {lib.path}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}

            {result.screenshotBase64 && (
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-[#A3A3A3]">
                  Genuine PNG Screenshot
                </h3>
                <div className="overflow-hidden rounded-2xl border border-[#525252]/40 bg-[#000000]">
                  <img
                    src={`data:image/png;base64,${result.screenshotBase64}`}
                    alt="Playwright diagnostic PNG capture"
                    className="w-full object-contain"
                  />
                </div>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
