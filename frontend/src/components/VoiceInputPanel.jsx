import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Loader2,
  Mic,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { apiFetch, formatReadableHttpError, getAuthHeaders } from "../api.js";

function pickRecorderMime() {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // Ignore probe error
    }
  }
  return "";
}

function formatTimer(ms) {
  const totalSec = Math.floor(Math.max(0, ms) / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function getMicErrorMessage(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Microphone permission was denied. Allow microphone access in your browser site settings (or open Z-Operator in its own browser tab) and try again, or type your task manually.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone device was detected. Connect a microphone and try again, or use manual text input.";
  }
  if (name === "NotReadableError") {
    return "Your microphone is currently busy in another app. Close the other app and try again.";
  }
  if (name === "SecurityError") {
    return "Your browser blocked microphone access in this context. Ensure you are on HTTPS or localhost and try again.";
  }
  return err?.message || "Could not start microphone recording. Use manual text input instead.";
}

const LANG_LABELS = {
  ta: "Tamil",
  en: "English",
  tanglish: "Tanglish (TA+EN)",
  unknown: "Detected",
};

export default function VoiceInputPanel({
  open,
  onClose,
  onApplyToForm,
  onConfirmLaunch,
  disabled = false,
}) {
  const [stage, setStage] = useState("idle"); // idle | recording | paused | processing | review
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [livePreview, setLivePreview] = useState("");
  const [previewLang, setPreviewLang] = useState("en-IN");
  const [processStep, setProcessStep] = useState("");
  const [retainRecording, setRetainRecording] = useState(false);
  const [forcePass2, setForcePass2] = useState(false);
  const [error, setError] = useState("");

  // Voice result + editable review state
  const [result, setResult] = useState(null);
  const [editedTranscript, setEditedTranscript] = useState("");
  const [editedPrompt, setEditedPrompt] = useState("");
  const [editedUrl, setEditedUrl] = useState("");
  const [reanalyzing, setReanalyzing] = useState(false);
  const [clarificationAck, setClarificationAck] = useState(false);

  // Vocabulary drawer
  const [vocabOpen, setVocabOpen] = useState(false);
  const [vocabData, setVocabData] = useState({ builtin: [], custom: [] });
  const [newTerm, setNewTerm] = useState("");
  const [newTermHint, setNewTermHint] = useState("");
  const [vocabBusy, setVocabBusy] = useState(false);
  const [engineInfo, setEngineInfo] = useState(null);

  const mediaRecorderRef = useRef(null);
  const streamRef = useRef(null);
  const chunksRef = useRef([]);
  const startedAtRef = useRef(0);
  const accumulatedMsRef = useRef(0);
  const timerRef = useRef(null);
  const rafRef = useRef(null);
  const audioCtxRef = useRef(null);
  const analyserRef = useRef(null);
  const speechRecRef = useRef(null);
  const abortRef = useRef(null);
  const cancelledRef = useRef(false);

  const stopMeter = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
    setLevel(0);
  }, []);

  const stopLiveSpeechPreview = useCallback(() => {
    if (speechRecRef.current) {
      try {
        speechRecRef.current.onend = null;
        speechRecRef.current.stop();
      } catch {
        // Ignore stop failure
      }
      speechRecRef.current = null;
    }
  }, []);

  const releaseStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop failure
        }
      }
      streamRef.current = null;
    }
  }, []);

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const resetAll = useCallback(() => {
    cancelledRef.current = true;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    stopTimer();
    stopMeter();
    stopLiveSpeechPreview();
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore stop error
      }
    }
    mediaRecorderRef.current = null;
    releaseStream();
    chunksRef.current = [];
    accumulatedMsRef.current = 0;
    startedAtRef.current = 0;
    setElapsedMs(0);
    setLivePreview("");
    setProcessStep("");
    setStage("idle");
  }, [releaseStream, stopLiveSpeechPreview, stopMeter, stopTimer]);

  const loadVoiceMeta = useCallback(async () => {
    try {
      const [status, vocab] = await Promise.all([
        apiFetch("/api/voice/status"),
        apiFetch("/api/voice/vocabulary"),
      ]);
      setEngineInfo(status);
      if (vocab) setVocabData(vocab);
    } catch {
      // Non-fatal metadata load
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadVoiceMeta();
    } else {
      resetAll();
      setError("");
      setResult(null);
      setEditedTranscript("");
      setEditedPrompt("");
      setEditedUrl("");
      setClarificationAck(false);
    }
    return () => {
      if (!open) return;
      stopTimer();
      stopMeter();
      stopLiveSpeechPreview();
    };
  }, [open, loadVoiceMeta, resetAll, stopLiveSpeechPreview, stopMeter, stopTimer]);

  const startLiveSpeechPreview = useCallback((lang) => {
    const SR =
      typeof window !== "undefined" &&
      (window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!SR) return;
    try {
      const rec = new SR();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = lang;
      rec.onresult = (event) => {
        let combined = "";
        for (let i = 0; i < event.results.length; i++) {
          combined += event.results[i][0].transcript + " ";
        }
        setLivePreview(combined.trim());
      };
      rec.onerror = () => {
        // Live preview is best-effort only; Gemini audio pipeline handles final accuracy
      };
      rec.start();
      speechRecRef.current = rec;
    } catch {
      // Ignore unsupported browser preview
    }
  }, []);

  const uploadAndTranscribe = useCallback(
    async (blob, durationMs) => {
      setStage("processing");
      setError("");
      setProcessStep("Uploading audio & running Pass 1 (gemini-3.5-transcribe)…");

      const ac = new AbortController();
      abortRef.current = ac;
      const timerHint = setTimeout(() => {
        setProcessStep("Running Pass 2 audio verification & Tanglish intent extraction…");
      }, 1800);

      try {
        const mime = (blob.type || "audio/webm").split(";")[0];
        const resp = await fetch("/api/voice/transcribe", {
          method: "POST",
          headers: getAuthHeaders({
            "Content-Type": mime || "application/octet-stream",
            "X-Voice-Mime": blob.type || mime || "audio/webm",
            "X-Voice-Duration-Ms": String(Math.round(durationMs || 0)),
            "X-Voice-Mode": "task",
            "X-Voice-Retain": retainRecording ? "true" : "false",
            "X-Voice-Force-Pass2": forcePass2 ? "true" : "false",
          }),
          body: blob,
          signal: ac.signal,
        });

        clearTimeout(timerHint);
        const ct = resp.headers.get("content-type") || "";
        const raw = await resp.text();
        let data = null;
        if (raw && !ct.toLowerCase().includes("text/html")) {
          try {
            data = JSON.parse(raw);
          } catch {
            data = null;
          }
        }
        if (!resp.ok) {
          throw new Error(
            data?.detail || formatReadableHttpError(resp.status, raw, ct, "/api/voice/transcribe")
          );
        }
        if (!data) {
          throw new Error("Voice server returned an empty or unexpected response.");
        }

        setResult(data);
        setEditedTranscript(data.corrected_transcript || data.pass1_transcript || "");
        setEditedPrompt(data.intent?.normalized_prompt || data.corrected_transcript || "");
        setEditedUrl(data.intent?.target_url || "");
        setClarificationAck(false);
        setStage("review");
      } catch (err) {
        clearTimeout(timerHint);
        if (err && err.name === "AbortError") {
          setStage("idle");
          return;
        }
        setError(err?.message || "Voice transcription failed. Please try again or type manually.");
        setStage("idle");
      } finally {
        abortRef.current = null;
        setProcessStep("");
      }
    },
    [forcePass2, retainRecording]
  );

  const handleStartRecording = async () => {
    setError("");
    setResult(null);
    setLivePreview("");
    cancelledRef.current = false;

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      setError(
        "Microphone recording is not supported in this browser context. Use manual text input instead."
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      streamRef.current = stream;

      const mimeType = pickRecorderMime();
      const recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: 48000,
      });
      chunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const finalDuration = accumulatedMsRef.current;
        stopTimer();
        stopMeter();
        stopLiveSpeechPreview();
        releaseStream();
        if (cancelledRef.current) {
          chunksRef.current = [];
          return;
        }
        const blob = new Blob(chunksRef.current, {
          type: mimeType || recorder.mimeType || "audio/webm",
        });
        chunksRef.current = [];
        if (blob.size < 400) {
          setError("Recording was too short. Hold and speak your instruction clearly, then stop.");
          setStage("idle");
          return;
        }
        void uploadAndTranscribe(blob, finalDuration);
      };

      // Audio level meter
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          src.connect(analyser);
          audioCtxRef.current = ctx;
          analyserRef.current = analyser;
          const dataArr = new Uint8Array(analyser.frequencyBinCount);
          const tick = () => {
            if (!analyserRef.current) return;
            analyserRef.current.getByteFrequencyData(dataArr);
            let sum = 0;
            for (let i = 0; i < dataArr.length; i++) sum += dataArr[i];
            setLevel(Math.min(100, Math.round((sum / dataArr.length / 128) * 100)));
            rafRef.current = requestAnimationFrame(tick);
          };
          rafRef.current = requestAnimationFrame(tick);
        }
      } catch {
        // Non-fatal meter error
      }

      mediaRecorderRef.current = recorder;
      recorder.start(250);
      accumulatedMsRef.current = 0;
      startedAtRef.current = Date.now();
      setElapsedMs(0);
      timerRef.current = setInterval(() => {
        setElapsedMs(accumulatedMsRef.current + (Date.now() - startedAtRef.current));
      }, 200);
      setStage("recording");
      startLiveSpeechPreview(previewLang);
    } catch (err) {
      releaseStream();
      setError(getMicErrorMessage(err));
      setStage("idle");
    }
  };

  const handlePauseRecording = () => {
    const rec = mediaRecorderRef.current;
    if (!rec || rec.state !== "recording") return;
    rec.pause();
    accumulatedMsRef.current += Date.now() - startedAtRef.current;
    stopTimer();
    stopLiveSpeechPreview();
    setElapsedMs(accumulatedMsRef.current);
    setLevel(0);
    setStage("paused");
  };

  const handleResumeRecording = () => {
    const rec = mediaRecorderRef.current;
    if (!rec || rec.state !== "paused") return;
    rec.resume();
    startedAtRef.current = Date.now();
    timerRef.current = setInterval(() => {
      setElapsedMs(accumulatedMsRef.current + (Date.now() - startedAtRef.current));
    }, 200);
    setStage("recording");
    startLiveSpeechPreview(previewLang);
  };

  const handleStopRecording = () => {
    const rec = mediaRecorderRef.current;
    if (!rec || rec.state === "inactive") return;
    if (rec.state === "recording") {
      accumulatedMsRef.current += Date.now() - startedAtRef.current;
    }
    rec.stop();
  };

  const handleReanalyze = async () => {
    if (!editedTranscript.trim() || reanalyzing) return;
    setReanalyzing(true);
    setError("");
    try {
      const intent = await apiFetch("/api/voice/interpret", {
        method: "POST",
        body: {
          transcript: editedTranscript.trim(),
          original_transcript: result?.pass1_transcript,
          mode: "task",
        },
      });
      setResult((prev) => (prev ? { ...prev, intent } : prev));
      setEditedPrompt(intent.normalized_prompt || editedTranscript.trim());
      if (intent.target_url) setEditedUrl(intent.target_url);
      setClarificationAck(false);
    } catch (err) {
      setError(err?.message || "Failed to re-analyze edited transcript.");
    } finally {
      setReanalyzing(false);
    }
  };

  const handleAddVocab = async (e) => {
    e.preventDefault();
    if (!newTerm.trim() || vocabBusy) return;
    setVocabBusy(true);
    try {
      const created = await apiFetch("/api/voice/vocabulary", {
        method: "POST",
        body: { term: newTerm.trim(), category: "custom", hints: newTermHint.trim() || undefined },
      });
      setVocabData((prev) => ({ ...prev, custom: [created, ...(prev.custom || [])] }));
      setNewTerm("");
      setNewTermHint("");
    } catch (err) {
      setError(err?.message || "Could not add vocabulary term.");
    } finally {
      setVocabBusy(false);
    }
  };

  const handleDeleteVocab = async (id) => {
    try {
      await apiFetch(`/api/voice/vocabulary/${encodeURIComponent(id)}`, { method: "DELETE" });
      setVocabData((prev) => ({ ...prev, custom: (prev.custom || []).filter((c) => c.id !== id) }));
    } catch {
      // Ignore delete error
    }
  };

  if (!open) return null;

  const intent = result?.intent;
  const hasCriticalAmbiguity = Boolean(
    intent?.needs_clarification ||
      (Array.isArray(result?.uncertain_spans) && result.uncertain_spans.some((u) => u.critical))
  );
  const canConfirmLaunch = Boolean(editedPrompt.trim()) && (!hasCriticalAmbiguity || clarificationAck) && !disabled;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
      <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-[#525252]/70 bg-[#262626] p-5 shadow-2xl space-y-4">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#525252]/40 pb-3">
          <div className="space-y-0.5">
            <h3 className="flex items-center gap-2 text-base font-bold text-white">
              <Mic className="h-4 w-4 text-[#3B82F6]" />
              Z-Operator Voice Intelligence (Tamil · English · Tanglish)
            </h3>
            <p className="text-[11px] text-[#A3A3A3]">
              Two-pass accuracy pipeline: {engineInfo?.preferred_model || "gemini-3.5-transcribe"} → audio verification &amp; intent extraction ({engineInfo?.fallback_model || "gemini-3.5-flash-lite"}). Recordings are deleted right after processing unless opted in.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setVocabOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#525252]/60 bg-[#000000]/50 px-2.5 py-1.5 text-[11px] text-[#A3A3A3] transition hover:text-white"
              title="Manage Tanglish & custom vocabulary"
            >
              <BookOpen className="h-3.5 w-3.5 text-[#8B5CF6]" />
              Vocabulary ({(vocabData.builtin?.length || 0) + (vocabData.custom?.length || 0)})
            </button>
            <button
              type="button"
              onClick={() => {
                resetAll();
                onClose();
              }}
              className="rounded-lg border border-[#525252]/60 bg-[#000000]/50 p-1.5 text-[#A3A3A3] transition hover:text-white"
              aria-label="Close voice panel"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Optional Vocabulary Drawer */}
        {vocabOpen && (
          <div className="rounded-xl border border-[#525252]/50 bg-[#000000]/55 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-white">
                Custom Tanglish &amp; Domain Vocabulary
              </p>
              <span className="text-[10px] text-[#A3A3A3]">
                {vocabData.builtin?.length || 0} built-in · {vocabData.custom?.length || 0} custom
              </span>
            </div>
            <form onSubmit={handleAddVocab} className="grid gap-2 sm:grid-cols-5">
              <input
                value={newTerm}
                onChange={(e) => setNewTerm(e.target.value)}
                placeholder="Term (e.g., Zepto, Playwright)"
                className="sm:col-span-2 rounded-lg border border-[#525252]/60 bg-[#262626] px-2.5 py-1.5 text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
              />
              <input
                value={newTermHint}
                onChange={(e) => setNewTermHint(e.target.value)}
                placeholder="Pronunciation hint (optional)"
                className="sm:col-span-2 rounded-lg border border-[#525252]/60 bg-[#262626] px-2.5 py-1.5 text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
              />
              <button
                type="submit"
                disabled={vocabBusy || newTerm.trim().length < 2}
                className="btn-primary !px-2.5 !py-1.5 text-xs disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                Add
              </button>
            </form>
            {Array.isArray(vocabData.custom) && vocabData.custom.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {vocabData.custom.map((item) => (
                  <span
                    key={item.id}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#525252]/50 bg-[#262626] px-2 py-0.5 text-[11px] text-white"
                  >
                    {item.term}
                    <button
                      type="button"
                      onClick={() => handleDeleteVocab(item.id)}
                      className="text-[#A3A3A3] hover:text-rose-400"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{error}</span>
          </div>
        )}

        {/* Recording Controls */}
        {stage !== "review" && (
          <div className="rounded-xl border border-[#525252]/50 bg-[#000000]/55 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <span
                  className={`inline-flex h-3 w-3 rounded-full ${
                    stage === "recording"
                      ? "bg-rose-500 animate-pulse"
                      : stage === "paused"
                        ? "bg-amber-400"
                        : stage === "processing"
                          ? "bg-[#3B82F6] animate-pulse"
                          : "bg-[#525252]"
                  }`}
                />
                <span className="font-mono text-sm font-semibold text-white">
                  {stage === "recording"
                    ? "RECORDING"
                    : stage === "paused"
                      ? "PAUSED"
                      : stage === "processing"
                        ? "PROCESSING AUDIO"
                        : "READY"}
                </span>
                <span className="font-mono text-xs text-[#A3A3A3] tabular-nums">
                  {formatTimer(elapsedMs)}
                </span>
              </div>

              <div className="flex items-center gap-2 text-[11px] text-[#A3A3A3]">
                <label htmlFor="voice-preview-lang">Live preview:</label>
                <select
                  id="voice-preview-lang"
                  value={previewLang}
                  onChange={(e) => setPreviewLang(e.target.value)}
                  disabled={stage === "recording" || stage === "processing"}
                  className="rounded-lg border border-[#525252]/60 bg-[#262626] px-2 py-1 text-[11px] text-white outline-none"
                >
                  <option value="en-IN">English (India)</option>
                  <option value="ta-IN">Tamil (India)</option>
                </select>
              </div>
            </div>

            {/* Audio Level Meter */}
            <div className="h-2 w-full overflow-hidden rounded-full bg-[#262626]">
              <div
                className={`h-full transition-all duration-75 ${
                  stage === "recording" ? "bg-gradient-to-r from-[#3B82F6] to-[#8B5CF6]" : "bg-[#525252]"
                }`}
                style={{ width: `${stage === "recording" ? Math.max(4, level) : 0}%` }}
              />
            </div>

            {livePreview && stage !== "processing" && (
              <div className="rounded-lg border border-[#525252]/40 bg-[#262626]/60 px-3 py-2 text-xs text-[#A3A3A3]">
                <span className="mr-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#93C5FD]">
                  Live Preview (unverified):
                </span>
                <span className="text-white">{livePreview}</span>
              </div>
            )}

            {stage === "processing" && (
              <div className="flex items-center gap-2.5 text-xs text-[#93C5FD]">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>{processStep || "Transcribing & verifying Tanglish speech…"}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-4 text-[11px] text-[#A3A3A3]">
                <label className="inline-flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={forcePass2}
                    onChange={(e) => setForcePass2(e.target.checked)}
                    disabled={stage === "processing"}
                  />
                  Always run Pass 2 verification
                </label>
                <label className="inline-flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={retainRecording}
                    onChange={(e) => setRetainRecording(e.target.checked)}
                    disabled={stage === "processing"}
                  />
                  Retain audio (off by default — auto-deleted)
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {stage === "idle" && (
                  <button
                    type="button"
                    onClick={handleStartRecording}
                    className="btn-primary px-4 py-2 text-xs font-semibold"
                  >
                    <Mic className="h-4 w-4" />
                    Start Recording
                  </button>
                )}
                {stage === "recording" && (
                  <>
                    <button
                      type="button"
                      onClick={handlePauseRecording}
                      className="btn-warning px-3.5 py-2 text-xs font-semibold"
                    >
                      <Pause className="h-3.5 w-3.5" />
                      Pause
                    </button>
                    <button
                      type="button"
                      onClick={handleStopRecording}
                      className="btn-success px-4 py-2 text-xs font-semibold"
                    >
                      <Square className="h-3.5 w-3.5" />
                      Stop &amp; Transcribe
                    </button>
                  </>
                )}
                {stage === "paused" && (
                  <>
                    <button
                      type="button"
                      onClick={handleResumeRecording}
                      className="btn-primary px-3.5 py-2 text-xs font-semibold"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Resume
                    </button>
                    <button
                      type="button"
                      onClick={handleStopRecording}
                      className="btn-success px-4 py-2 text-xs font-semibold"
                    >
                      <Square className="h-3.5 w-3.5" />
                      Stop &amp; Transcribe
                    </button>
                  </>
                )}
                {(stage === "recording" || stage === "paused" || stage === "processing") && (
                  <button
                    type="button"
                    onClick={resetAll}
                    className="btn-destructive px-3 py-2 text-xs font-semibold"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Review & Explicit Confirmation View */}
        {stage === "review" && result && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono">
              <span className="rounded-lg border border-blue-500/40 bg-blue-500/10 px-2 py-0.5 text-blue-300">
                {LANG_LABELS[result.detected_language] || "Detected"}
              </span>
              <span className="rounded-lg border border-[#525252]/60 bg-[#000000]/60 px-2 py-0.5 text-[#A3A3A3]">
                Pass 1: {result.pass1_model} ({result.timings_ms?.pass1_ms || 0}ms)
              </span>
              {result.pass2_ran ? (
                <span className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                  Pass 2 Verified ({result.timings_ms?.pass2_ms || 0}ms)
                </span>
              ) : (
                <span className="rounded-lg border border-[#525252]/50 bg-[#000000]/50 px-2 py-0.5 text-[#A3A3A3]">
                  Pass 2 Skipped ({result.pass2_reason})
                </span>
              )}
              {result.temp_audio_deleted && !result.audio_retained && (
                <span className="inline-flex items-center gap-1 rounded-lg border border-[#525252]/50 bg-[#000000]/50 px-2 py-0.5 text-[#A3A3A3]">
                  <ShieldCheck className="h-3 w-3 text-emerald-400" />
                  Temp audio deleted
                </span>
              )}
            </div>

            {result.audio_quality_notes && (
              <p className="rounded-lg border border-amber-500/30 bg-amber-950/20 px-3 py-1.5 text-[11px] text-amber-200">
                Audio note: {result.audio_quality_notes}
              </p>
            )}

            {/* Original Pass 1 Transcript */}
            <div className="space-y-1">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">
                Original Transcript (Pass 1)
              </p>
              <div className="rounded-xl border border-[#525252]/40 bg-[#000000]/45 px-3 py-2 text-xs text-[#A3A3A3]">
                {result.pass1_transcript}
              </div>
            </div>

            {/* Editable Corrected Transcript */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-[10px] font-semibold uppercase tracking-wider text-white">
                  Corrected Transcript (Editable — verify Tamil/Tanglish terms, prices &amp; negations)
                </label>
                <button
                  type="button"
                  disabled={reanalyzing || !editedTranscript.trim()}
                  onClick={handleReanalyze}
                  className="inline-flex items-center gap-1 rounded-lg border border-[#525252]/60 bg-[#000000]/60 px-2.5 py-1 text-[10px] text-white transition hover:border-[#3B82F6] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${reanalyzing ? "animate-spin" : ""}`} />
                  {reanalyzing ? "Re-analyzing..." : "Re-analyze Intent"}
                </button>
              </div>
              <textarea
                rows={2}
                value={editedTranscript}
                onChange={(e) => setEditedTranscript(e.target.value)}
                className="w-full resize-none rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-2 text-xs text-white outline-none focus:border-[#3B82F6]"
              />
              {Array.isArray(result.corrections_made) && result.corrections_made.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {result.corrections_made.map((c, idx) => (
                    <span
                      key={idx}
                      className="rounded-md border border-emerald-500/30 bg-emerald-950/20 px-2 py-0.5 text-[10px] text-emerald-200"
                      title={c.reason}
                    >
                      &ldquo;{c.from}&rdquo; → &ldquo;{c.to}&rdquo;
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Clarification / Uncertainty Warning */}
            {hasCriticalAmbiguity && (
              <div className="rounded-xl border border-amber-500/45 bg-amber-950/25 p-3.5 space-y-2 text-xs">
                <p className="flex items-center gap-1.5 font-semibold text-amber-200">
                  <AlertTriangle className="h-4 w-4 text-amber-400" />
                  Clarification Needed Before Executing
                </p>
                {Array.isArray(result.uncertain_spans) && result.uncertain_spans.length > 0 && (
                  <ul className="list-disc pl-5 text-[11px] text-amber-100/90 space-y-0.5">
                    {result.uncertain_spans.map((u, idx) => (
                      <li key={idx}>
                        <span className="font-mono font-semibold">&ldquo;{u.text}&rdquo;</span>: {u.reason}
                      </li>
                    ))}
                  </ul>
                )}
                {Array.isArray(intent?.clarification_questions) && intent.clarification_questions.length > 0 && (
                  <ul className="list-disc pl-5 text-[11px] text-amber-100/90 space-y-0.5">
                    {intent.clarification_questions.map((q, idx) => (
                      <li key={idx}>{q}</li>
                    ))}
                  </ul>
                )}
                <label className="inline-flex items-center gap-2 pt-1 text-[11px] text-white">
                  <input
                    type="checkbox"
                    checked={clarificationAck}
                    onChange={(e) => setClarificationAck(e.target.checked)}
                  />
                  I reviewed and confirmed the values, website, and constraints below.
                </label>
              </div>
            )}

            {/* Normalized English Task Prompt & Target URL */}
            <div className="space-y-2">
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-white">
                Normalized English Task Prompt (Editable)
              </label>
              <input
                type="url"
                value={editedUrl}
                onChange={(e) => setEditedUrl(e.target.value)}
                placeholder="Optional starting URL detected from speech"
                className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 font-mono text-xs text-white placeholder-[#A3A3A3] outline-none focus:border-[#3B82F6]"
              />
              <textarea
                rows={3}
                value={editedPrompt}
                onChange={(e) => setEditedPrompt(e.target.value)}
                className="w-full resize-none rounded-xl border border-[#3B82F6]/60 bg-[#000000]/60 px-3 py-2 text-sm text-white outline-none focus:border-[#3B82F6]"
              />
            </div>

            {/* Structured Extracted Requirements */}
            {intent && (
              <div className="grid gap-2 rounded-xl border border-[#525252]/40 bg-[#000000]/45 p-3 text-[11px] sm:grid-cols-2">
                {intent.target_site && (
                  <div>
                    <span className="text-[#A3A3A3]">Website: </span>
                    <span className="font-semibold text-white">{intent.target_site}</span>
                  </div>
                )}
                {intent.output_format && intent.output_format !== "none" && (
                  <div>
                    <span className="text-[#A3A3A3]">Output Format: </span>
                    <span className="font-mono uppercase text-emerald-300">{intent.output_format}</span>
                  </div>
                )}
                {(intent.min_price !== null || intent.max_price !== null) && (
                  <div>
                    <span className="text-[#A3A3A3]">Price Range: </span>
                    <span className="font-mono text-white">
                      {intent.min_price !== null ? `₹${intent.min_price}` : "any"} –{" "}
                      {intent.max_price !== null ? `₹${intent.max_price}` : "any"}
                    </span>
                  </div>
                )}
                {intent.quantity !== null && (
                  <div>
                    <span className="text-[#A3A3A3]">Quantity / Count: </span>
                    <span className="font-mono text-white">{intent.quantity}</span>
                  </div>
                )}
                {intent.search_keywords?.length > 0 && (
                  <div className="sm:col-span-2">
                    <span className="text-[#A3A3A3]">Keywords: </span>
                    <span className="text-white">{intent.search_keywords.join(", ")}</span>
                  </div>
                )}
                {intent.filters?.length > 0 && (
                  <div className="sm:col-span-2">
                    <span className="text-[#A3A3A3]">Filters: </span>
                    <span className="text-white">{intent.filters.join(", ")}</span>
                  </div>
                )}
                {intent.required_fields?.length > 0 && (
                  <div className="sm:col-span-2">
                    <span className="text-[#A3A3A3]">Required Fields: </span>
                    <span className="text-white">{intent.required_fields.join(", ")}</span>
                  </div>
                )}
                {intent.negative_instructions?.length > 0 && (
                  <div className="sm:col-span-2">
                    <span className="text-rose-300 font-semibold">Do NOT: </span>
                    <span className="text-rose-200">{intent.negative_instructions.join("; ")}</span>
                  </div>
                )}
              </div>
            )}

            {/* Confirmation Buttons */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#525252]/40 pt-3">
              <button
                type="button"
                onClick={() => {
                  setResult(null);
                  setStage("idle");
                  setError("");
                }}
                className="btn-secondary px-3 py-2 text-xs"
              >
                <Mic className="h-3.5 w-3.5" />
                Record Again
              </button>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!editedPrompt.trim()}
                  onClick={() => {
                    onApplyToForm(editedPrompt.trim(), editedUrl.trim() || "");
                    onClose();
                  }}
                  className="btn-secondary px-3.5 py-2 text-xs font-semibold disabled:opacity-50"
                >
                  Edit in Task Box
                </button>
                <button
                  type="button"
                  disabled={!canConfirmLaunch}
                  onClick={() => {
                    onConfirmLaunch(editedPrompt.trim(), editedUrl.trim() || null);
                    onClose();
                  }}
                  className="btn-success px-4 py-2 text-xs font-semibold disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Confirm &amp; Launch Agent
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
