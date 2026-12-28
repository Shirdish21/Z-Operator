import React, { useCallback, useRef, useState } from "react";
import { Loader2, Mic, Pause, Play, Square, X } from "lucide-react";
import { formatReadableHttpError, getAuthHeaders } from "../api.js";

function pickMime() {
  if (typeof MediaRecorder === "undefined") return "";
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {
      // Ignore probe error
    }
  }
  return "";
}

/**
 * Compact inline microphone recorder for Additional Instructions during active task execution.
 * Transcribes Tamil/English/Tanglish via the server two-pass pipeline and inserts the normalized
 * English instruction into the editable input field — never interrupting or replacing the running task.
 */
export default function VoiceMicButton({ taskId, onTranscript, onError, disabled = false }) {
  const [state, setState] = useState("idle"); // idle | recording | paused | processing
  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const chunksRef = useRef([]);
  const startMsRef = useRef(0);
  const accMsRef = useRef(0);
  const cancelledRef = useRef(false);
  const abortRef = useRef(null);

  const release = useCallback(() => {
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) {
        try {
          t.stop();
        } catch {
          // Ignore track error
        }
      }
      streamRef.current = null;
    }
  }, []);

  const upload = useCallback(
    async (blob, durationMs) => {
      setState("processing");
      const ac = new AbortController();
      abortRef.current = ac;
      try {
        const mime = (blob.type || "audio/webm").split(";")[0];
        const resp = await fetch("/api/voice/transcribe", {
          method: "POST",
          headers: getAuthHeaders({
            "Content-Type": mime || "application/octet-stream",
            "X-Voice-Mime": blob.type || mime || "audio/webm",
            "X-Voice-Duration-Ms": String(Math.round(durationMs || 0)),
            "X-Voice-Mode": "additional_instruction",
            ...(taskId ? { "X-Voice-Task-Id": taskId } : {}),
          }),
          body: blob,
          signal: ac.signal,
        });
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
        const text =
          data?.intent?.normalized_prompt ||
          data?.corrected_transcript ||
          data?.pass1_transcript ||
          "";
        if (text && onTranscript) {
          onTranscript(text, data);
        }
      } catch (err) {
        if (err && err.name === "AbortError") return;
        if (onError) onError(err?.message || "Voice transcription failed.");
      } finally {
        abortRef.current = null;
        setState("idle");
      }
    },
    [onError, onTranscript, taskId]
  );

  const handleStart = async () => {
    if (disabled || state !== "idle") return;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      if (onError) onError("Microphone is not supported in this browser context.");
      return;
    }
    cancelledRef.current = false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      streamRef.current = stream;
      const mimeType = pickMime();
      const rec = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: 48000,
      });
      chunksRef.current = [];
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      rec.onstop = () => {
        const dur = accMsRef.current;
        release();
        if (cancelledRef.current) {
          chunksRef.current = [];
          setState("idle");
          return;
        }
        const blob = new Blob(chunksRef.current, { type: mimeType || rec.mimeType || "audio/webm" });
        chunksRef.current = [];
        if (blob.size < 400) {
          if (onError) onError("Recording was too short. Try again.");
          setState("idle");
          return;
        }
        void upload(blob, dur);
      };
      recorderRef.current = rec;
      rec.start(250);
      accMsRef.current = 0;
      startMsRef.current = Date.now();
      setState("recording");
    } catch (err) {
      release();
      if (onError) {
        onError(
          err?.name === "NotAllowedError"
            ? "Microphone permission denied. Allow mic access or type your instruction."
            : err?.message || "Could not access microphone."
        );
      }
      setState("idle");
    }
  };

  const handlePauseToggle = () => {
    const rec = recorderRef.current;
    if (!rec) return;
    if (state === "recording") {
      rec.pause();
      accMsRef.current += Date.now() - startMsRef.current;
      setState("paused");
    } else if (state === "paused") {
      rec.resume();
      startMsRef.current = Date.now();
      setState("recording");
    }
  };

  const handleStop = () => {
    const rec = recorderRef.current;
    if (!rec || rec.state === "inactive") return;
    if (rec.state === "recording") accMsRef.current += Date.now() - startMsRef.current;
    rec.stop();
  };

  const handleCancel = () => {
    cancelledRef.current = true;
    if (abortRef.current) abortRef.current.abort();
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        // Ignore stop failure
      }
    }
    release();
    setState("idle");
  };

  if (state === "processing") {
    return (
      <div className="inline-flex items-center gap-1.5 rounded-xl border border-[#3B82F6]/40 bg-[#000000]/70 px-2.5 py-2 text-[11px] text-[#93C5FD]">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        <button type="button" onClick={handleCancel} className="text-[#A3A3A3] hover:text-white" title="Cancel">
          <X className="h-3 w-3" />
        </button>
      </div>
    );
  }

  if (state === "recording" || state === "paused") {
    return (
      <div className="inline-flex items-center gap-1 rounded-xl border border-rose-500/50 bg-rose-950/30 px-2 py-1.5">
        <span className={`h-2 w-2 rounded-full ${state === "recording" ? "bg-rose-500 animate-pulse" : "bg-amber-400"}`} />
        <button
          type="button"
          onClick={handlePauseToggle}
          className="rounded p-1 text-white hover:bg-[#525252]/40"
          title={state === "recording" ? "Pause" : "Resume"}
        >
          {state === "recording" ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
        </button>
        <button
          type="button"
          onClick={handleStop}
          className="rounded p-1 text-emerald-300 hover:bg-[#525252]/40"
          title="Stop & transcribe"
        >
          <Square className="h-3 w-3" />
        </button>
        <button
          type="button"
          onClick={handleCancel}
          className="rounded p-1 text-[#A3A3A3] hover:text-rose-300"
          title="Cancel"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={handleStart}
      className="btn-secondary !px-2.5 !py-2 text-xs disabled:opacity-50"
      title="Speak additional instruction (Tamil / English / Tanglish)"
      aria-label="Record voice additional instruction"
    >
      <Mic className="h-3.5 w-3.5 text-[#3B82F6]" />
    </button>
  );
}
