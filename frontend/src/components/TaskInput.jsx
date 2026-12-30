import React, { useState } from "react";
import { Play, Globe, Sparkles, Mic } from "lucide-react";
import GlowCard from "./GlowCard.jsx";
import VoiceInputPanel from "./VoiceInputPanel.jsx";
import BrowserSelector from "./BrowserSelector.jsx";

const PRESETS = [
  {
    label: "Read Example.com",
    url: "https://example.com",
    prompt: "Open https://example.com, inspect the DOM, extract the heading and summary text, and finish with a verified report.",
  },
  {
    label: "Quotes Multi-Page Extract",
    url: "https://quotes.toscrape.com",
    prompt: "Open https://quotes.toscrape.com, extract the quotes on page 1, click Next to go to page 2, extract those quotes too, and finish with all records ready for CSV/XLSX export.",
  },
  {
    label: "Demo CRM Approval Flow",
    url: `${window.location.origin}/demo/crm.html`,
    prompt: "Open the local Demo CRM page, read the existing enquiries, then fill out and submit a new enquiry for Priya Sharma (priya@orbit.example) asking about enterprise deployment. Pause for approval before submitting.",
  },
];

export default function TaskInput({ onRun, disabled = false }) {
  const [instruction, setInstruction] = useState("");
  const [targetUrl, setTargetUrl] = useState("");
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [browserType, setBrowserType] = useState("managed");
  const [browserProfileId, setBrowserProfileId] = useState(null);
  const [useDedicatedFallback, setUseDedicatedFallback] = useState(false);

  const buildBrowserOptions = () => ({
    browser_type: browserType,
    browser_profile_id: browserType === "my_edge" ? browserProfileId : null,
    use_dedicated_edge_fallback: browserType === "my_edge" ? useDedicatedFallback : false,
  });

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!instruction.trim() || disabled) return;
    onRun(instruction.trim(), targetUrl.trim() || null, buildBrowserOptions());
  };

  return (
    <GlowCard className="p-5" glow glowColor="rgba(59, 130, 246, 0.16)">
      <form onSubmit={handleSubmit} className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-xs font-semibold uppercase tracking-[0.14em] text-white">
            Autonomous Task Brief
          </label>
          <div className="flex flex-wrap gap-1.5">
            {PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                disabled={disabled}
                onClick={() => {
                  setTargetUrl(preset.url);
                  setInstruction(preset.prompt);
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#525252]/50 bg-[#000000]/40 px-2.5 py-1 text-[11px] text-[#A3A3A3] transition hover:border-[#3B82F6]/60 hover:text-white hover:shadow-[0_0_12px_rgba(59,130,246,0.15)] disabled:opacity-50"
              >
                <Sparkles className="h-3 w-3 text-[#8B5CF6]" />
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        <div className="relative">
          <Globe className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#A3A3A3]" />
          <input
            type="url"
            value={targetUrl}
            onChange={(e) => setTargetUrl(e.target.value)}
            disabled={disabled}
            placeholder="Optional starting URL (e.g., https://quotes.toscrape.com)"
            className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 py-2.5 pl-9 pr-3 text-xs font-mono text-white placeholder-[#A3A3A3]/50 outline-none transition focus:border-[#3B82F6]"
          />
        </div>

        <textarea
          rows={3}
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          disabled={disabled}
          placeholder="Describe the real browser task to perform autonomously (navigation, extraction, multi-page clicking, form filling with approval gate)..."
          className="w-full resize-none rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2.5 text-sm text-white placeholder-[#A3A3A3]/50 outline-none transition focus:border-[#3B82F6]"
        />

        <BrowserSelector
          value={browserType}
          onChange={setBrowserType}
          profileId={browserProfileId}
          onProfileChange={setBrowserProfileId}
          useDedicatedFallback={useDedicatedFallback}
          onDedicatedFallbackChange={setUseDedicatedFallback}
          disabled={disabled}
        />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[11px] text-[#A3A3A3]">
            {browserType === "my_edge"
              ? "Runs in your selected Microsoft Edge environment with manual MFA/SSO handoff support."
              : "Executes in an isolated managed Playwright browser with automatic approval gating on consequential writes."}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => setVoiceOpen(true)}
              className="btn-secondary shrink-0 px-3.5 py-2.5 text-xs font-semibold disabled:opacity-50"
              title="Speak your task in Tamil, English, or Tanglish"
            >
              <Mic className="h-4 w-4 text-[#3B82F6]" />
              Voice Input
            </button>
            <button
              type="submit"
              disabled={disabled || !instruction.trim()}
              className="btn-primary shrink-0 px-5 py-2.5 text-sm font-semibold"
            >
              <Play className="h-4 w-4" />
              Launch Agent
            </button>
          </div>
        </div>
      </form>

      <VoiceInputPanel
        open={voiceOpen}
        onClose={() => setVoiceOpen(false)}
        disabled={disabled}
        onApplyToForm={(prompt, url) => {
          setInstruction(prompt);
          if (url) setTargetUrl(url);
        }}
        onConfirmLaunch={(prompt, url) => {
          setInstruction(prompt);
          if (url) setTargetUrl(url);
          onRun(prompt, url || null, buildBrowserOptions());
        }}
      />
    </GlowCard>
  );
}


