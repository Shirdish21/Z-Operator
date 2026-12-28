import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";
import { PROJECT_ROOT } from "./paths.ts";
import { formatVocabularyForPrompt, KNOWN_SITE_URLS } from "./voiceDictionary.ts";

// Dedicated v1beta client for Gemini audio transcription (gemini-3.5-transcribe)
// and fast multimodal Tanglish verification / intent interpretation (gemini-3.5-flash-lite).
const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

export const PREFERRED_TRANSCRIBE_MODEL = "gemini-3.5-transcribe";
export const FALLBACK_AUDIO_MODEL = "gemini-3.5-flash-lite";
export const INTENT_MODEL = "gemini-3.5-flash-lite";
export const MAX_AUDIO_BYTES = 15 * 1024 * 1024; // 15 MB cap

export const VOICE_TMP_DIR = path.resolve(PROJECT_ROOT, "data", "voice_tmp");
export const VOICE_RETAINED_DIR = path.resolve(PROJECT_ROOT, "data", "voice_retained");
fs.mkdirSync(VOICE_TMP_DIR, { recursive: true });
fs.mkdirSync(VOICE_RETAINED_DIR, { recursive: true });

// Cleanup stale temp recordings (>1 hour old) on module load
try {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const name of fs.readdirSync(VOICE_TMP_DIR)) {
    const full = path.join(VOICE_TMP_DIR, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(full);
    } catch {
      // Ignore single-file cleanup error
    }
  }
} catch {
  // Ignore startup sweep error
}

const SUPPORTED_MIME_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp3": "mp3",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/mp4": "mp4",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
};

export function normalizeAudioMime(rawMime?: string | null): {
  mimeType: string;
  ext: string;
} | null {
  const base = String(rawMime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!base) return { mimeType: "audio/webm", ext: "webm" };
  const ext = SUPPORTED_MIME_EXT[base];
  if (!ext) return null;
  // Standardize video/webm (from MediaRecorder fallback) and wave aliases for Gemini
  const canonical =
    base === "video/webm"
      ? "audio/webm"
      : base === "audio/x-wav" || base === "audio/wave"
        ? "audio/wav"
        : base === "audio/x-m4a" || base === "audio/m4a"
          ? "audio/mp4"
          : base;
  return { mimeType: canonical, ext };
}

function isInsideDir(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase + path.sep);
}

export function deleteRetainedAudioIfPresent(storedName?: string | null): void {
  if (!storedName) return;
  const safeName = path.basename(storedName);
  const full = path.resolve(VOICE_RETAINED_DIR, safeName);
  if (!isInsideDir(full, VOICE_RETAINED_DIR)) return;
  try {
    if (fs.existsSync(full)) fs.unlinkSync(full);
  } catch {
    // Ignore delete failure
  }
}

export interface VoiceCorrection {
  from: string;
  to: string;
  reason: string;
}

export interface UncertainSpan {
  text: string;
  reason: string;
  critical: boolean;
}

export interface VoiceIntentResult {
  normalized_prompt: string;
  target_site: string | null;
  target_url: string | null;
  objective: string;
  actions: string[];
  search_keywords: string[];
  filters: string[];
  max_price: number | null;
  min_price: number | null;
  quantity: number | null;
  required_fields: string[];
  output_format: "excel" | "csv" | "json" | "pdf" | "summary" | "none";
  constraints: string[];
  negative_instructions: string[];
  uncertain_items: Array<{
    field: string;
    value: string;
    question: string;
    critical: boolean;
  }>;
  needs_clarification: boolean;
  clarification_questions: string[];
  intent_summary: string;
}

export interface VoiceTranscriptionPipelineResult {
  pass1_transcript: string;
  corrected_transcript: string;
  pass1_model: string;
  pass2_model: string | null;
  pass2_ran: boolean;
  pass2_reason: string;
  used_fallback: boolean;
  detected_language: "ta" | "en" | "tanglish" | "unknown";
  corrections_made: VoiceCorrection[];
  uncertain_spans: UncertainSpan[];
  audio_quality_notes: string | null;
  intent: VoiceIntentResult | null;
  timings_ms: {
    pass1_ms: number;
    pass2_ms: number;
    intent_ms: number;
    total_ms: number;
  };
  audio_retained: boolean;
  temp_audio_deleted: boolean;
  mime_type: string;
  size_bytes: number;
  duration_ms: number | null;
}

export function getVoiceEngineStatus() {
  const configured = Boolean((process.env.GEMINI_API_KEY || "").trim());
  return {
    available: configured,
    preferred_model: PREFERRED_TRANSCRIBE_MODEL,
    fallback_model: FALLBACK_AUDIO_MODEL,
    intent_model: INTENT_MODEL,
    free_tier_compatible: true,
    api_version: "v1beta",
    max_audio_bytes: MAX_AUDIO_BYTES,
    supported_formats: Object.keys(SUPPORTED_MIME_EXT),
    retention_default: false,
    note: configured
      ? "Uses dedicated gemini-3.5-transcribe (Pass 1) with gemini-3.5-flash-lite fallback, audio verification (Pass 2), and Tanglish intent extraction."
      : "GEMINI_API_KEY is not set on the server. Voice transcription requires a server-side Gemini key.",
  };
}

function classifyGeminiVoiceError(err: unknown): {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
} {
  const anyErr = err as { status?: number; code?: string | number; message?: string };
  const rawMsg = String(anyErr?.message || err || "Unknown voice processing error.");
  const status = typeof anyErr?.status === "number" ? anyErr.status : 0;

  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(rawMsg)) {
    return {
      status: 429,
      code: "rate_limit",
      message:
        "Gemini free-tier rate limit reached while processing voice audio. Wait a few seconds and try again, or use manual text input.",
      retryable: true,
    };
  }
  if (status === 403 || status === 401 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(rawMsg)) {
    return {
      status: 503,
      code: "auth_error",
      message:
        "Voice transcription cannot authenticate with Gemini. Check GEMINI_API_KEY in Settings > Secrets.",
      retryable: false,
    };
  }
  if (status === 404 || /NOT_FOUND/i.test(rawMsg)) {
    return {
      status: 404,
      code: "model_not_found",
      message: rawMsg.slice(0, 220),
      retryable: false,
    };
  }
  if (/AbortError|timeout|timed out/i.test(rawMsg)) {
    return {
      status: 504,
      code: "timeout",
      message: "Voice transcription timed out. Try a shorter recording or type your instruction manually.",
      retryable: true,
    };
  }
  if (status >= 500 || /ECONNRESET|ETIMEDOUT|UNAVAILABLE|fetch failed/i.test(rawMsg)) {
    return {
      status: 502,
      code: "upstream_error",
      message: "Temporary Gemini audio service issue. Retrying or using text input is recommended.",
      retryable: true,
    };
  }
  return {
    status: 500,
    code: "voice_error",
    message: rawMsg.slice(0, 260),
    retryable: false,
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Voice API call timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Voice request cancelled by user."));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    promise.then(
      (val) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function safeParseJson<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```json\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1] : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    const objMatch = candidate.match(/\{[\s\S]*\}/);
    if (objMatch) {
      try {
        return JSON.parse(objMatch[0]) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function detectTranscriptLanguage(text: string): "ta" | "en" | "tanglish" | "unknown" {
  const s = String(text || "").trim();
  if (!s) return "unknown";
  const hasTamilScript = /[\u0B80-\u0BFF]/.test(s);
  const hasLatin = /[A-Za-z]/.test(s);
  const tanglishMarkers =
    /\b(paaru|paarunga|thedu|thedunga|pannu|pannunga|venum|vendam|vendaam|koodathu|illama|pannathe|kulla|keela|mela|mattum|roobai|ruba|aayiram|rendu|moonu|naalu|anju|patthu|eduthu|kodu|podu|vaangu|anuppu|ella|konjam|la|oda|irukka|sollu|sollunga|poyi|poi|vandu|vanthu|nalla|kammi|athigam)\b/i;
  const hasTanglish = tanglishMarkers.test(s);
  if (hasTamilScript && hasLatin) return "tanglish";
  if (hasTamilScript) return "ta";
  if (hasTanglish && hasLatin) return "tanglish";
  if (hasLatin) return "en";
  return "unknown";
}

/**
 * Decides whether Pass 2 (audio-vs-transcript verification) is genuinely worthwhile.
 * Skips unnecessary second-pass API calls when Pass 1 is already short, clean,
 * unambiguous English without prices, quantities, negations, or Tanglish/tech terms.
 */
export function shouldRunPass2(
  transcript: string,
  customTerms: Array<{ term: string }> = [],
  forcePass2 = false
): { run: boolean; reason: string } {
  if (forcePass2) return { run: true, reason: "forced_by_request" };
  const s = String(transcript || "").trim();
  if (!s) return { run: false, reason: "empty_transcript" };

  if (/[\u0B80-\u0BFF]/.test(s)) {
    return { run: true, reason: "tamil_or_tanglish_script_detected" };
  }
  if (detectTranscriptLanguage(s) === "tanglish") {
    return { run: true, reason: "tanglish_colloquial_markers_detected" };
  }
  if (/\[inaudible\]|\[unclear\]|\?\?\?|\.\.\./i.test(s)) {
    return { run: true, reason: "pass1_uncertainty_markers" };
  }
  if (
    /\b(don't|do not|dont|never|without|exclude|no |not |vendam|koodathu|illama|pannathe|skip|avoid)\b/i.test(
      s
    )
  ) {
    return { run: true, reason: "negation_or_exclusion_constraint" };
  }
  if (/\d|rupee|roobai|ruba|rs\.?|inr|₹|thousand|hundred|kulla|under|below|above|top\s+\w+/i.test(s)) {
    return { run: true, reason: "numbers_prices_or_quantities" };
  }
  if (
    /\b(gemini|playwright|chromium|firebase|firestore|amazon|flipkart|zepto|blinkit|swiggy|zomato|myntra|meesho|dom|api|oauth|excel|xlsx|csv|json|pdf|play\s+right|flip\s+card|jepto|fire\s+base|x\s+l)\b/i.test(
      s
    )
  ) {
    return { run: true, reason: "technical_or_site_vocabulary" };
  }
  for (const c of customTerms) {
    const t = String(c.term || "").trim();
    if (t && t.length >= 3 && s.toLowerCase().includes(t.toLowerCase().slice(0, 3))) {
      return { run: true, reason: "custom_vocabulary_match" };
    }
  }
  if (s.split(/\s+/).length >= 16) {
    return { run: true, reason: "long_multi_clause_instruction" };
  }
  return { run: false, reason: "pass1_clean_simple_english" };
}

async function runPass1Transcribe(
  base64Audio: string,
  mimeType: string,
  vocabPrompt: string,
  signal?: AbortSignal
): Promise<{ transcript: string; model: string; usedFallback: boolean }> {
  const pass1Instruction =
    "Transcribe this audio verbatim. The speaker may speak English, Tamil, or Chennai-style Tanglish (Tamil and English mixed in the same sentence). " +
    "Preserve the exact spoken words and meaning — do NOT translate, do NOT summarize, do NOT invent missing words. " +
    "If a word is genuinely inaudible, write [inaudible]. Keep English brand/tech names in standard English spelling and Tamil words accurately in Tamil script or clear transliteration. " +
    "Common vocabulary reference:\n" +
    vocabPrompt;

  // Attempt preferred dedicated model (gemini-3.5-transcribe) with 1 quick retry on transient errors
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await withTimeout(
        audioAi.interactions.create({
          model: PREFERRED_TRANSCRIBE_MODEL,
          input: [
            { type: "audio", data: base64Audio, mime_type: mimeType },
            { type: "text", text: "Transcribe this audio accurately preserving Tamil, English, and Tanglish words." },
          ],
          store: false,
        }),
        28_000,
        signal
      );
      const text = String(resp.output_text || "").trim();
      return { transcript: text, model: PREFERRED_TRANSCRIBE_MODEL, usedFallback: false };
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw err;
      const info = classifyGeminiVoiceError(err);
      if (!info.retryable || attempt === 1) break;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }

  // Fallback to gemini-3.5-flash-lite multimodal audio input
  console.warn(
    `[Z-Operator Voice] Primary model ${PREFERRED_TRANSCRIBE_MODEL} failed (${classifyGeminiVoiceError(lastErr).code}), falling back to ${FALLBACK_AUDIO_MODEL}.`
  );
  try {
    const resp = await withTimeout(
      audioAi.interactions.create({
        model: FALLBACK_AUDIO_MODEL,
        input: [
          { type: "audio", data: base64Audio, mime_type: mimeType },
          { type: "text", text: pass1Instruction },
        ],
        store: false,
      }),
      30_000,
      signal
    );
    const text = String(resp.output_text || "").trim();
    return { transcript: text, model: FALLBACK_AUDIO_MODEL, usedFallback: true };
  } catch (fallbackErr) {
    throw fallbackErr;
  }
}

interface Pass2RawJson {
  corrected_transcript?: string;
  detected_language?: string;
  corrections_made?: Array<{ from?: string; to?: string; reason?: string }>;
  uncertain_spans?: Array<{ text?: string; reason?: string; critical?: boolean }>;
  audio_quality_notes?: string | null;
}

async function runPass2Verify(
  base64Audio: string,
  mimeType: string,
  pass1Transcript: string,
  vocabPrompt: string,
  signal?: AbortSignal
): Promise<Pass2RawJson | null> {
  const prompt = [
    "You are Pass 2 of a high-accuracy Tamil/English/Tanglish speech verification pipeline.",
    "Listen carefully to the ORIGINAL AUDIO and compare it word-by-word against the PASS 1 TRANSCRIPT below.",
    "Your job is ONLY to fix genuine recognition errors — especially:",
    "- English technical & brand names pronounced with a Tamil accent (Gemini, Playwright, Chromium, Firebase, Amazon, Flipkart, Zepto, DOM, API, Excel, etc.)",
    "- Numbers, prices (rupees/roobai), quantities, star ratings, sizes, colors",
    "- Critical NEGATIONS (don't, not, without, vendam, koodathu, illama, pannathe, checkout pannathe, buy pannathe)",
    "- Chennai colloquial Tanglish words",
    "STRICT RULES:",
    "1. Preserve the spoken language/code-mixing AND script — do NOT translate Tanglish/Tamil into English in corrected_transcript. If PASS 1 uses Tamil script (தமிழ்), keep Tamil words in Tamil script; only fix misheard brand/tech names (e.g., 'ஜப்தோயில்' -> 'Zepto-வில்').",
    "2. Do NOT invent words that were not spoken and do NOT drop requirements.",
    "3. If a word, price, quantity, website name, or negation is genuinely unclear in the audio, keep the best literal attempt AND add it to uncertain_spans with critical: true.",
    "4. If Pass 1 is already exact, keep corrected_transcript identical and corrections_made empty.",
    "",
    `PASS 1 TRANSCRIPT:\n"""${pass1Transcript}"""`,
    "",
    `VOCABULARY REFERENCE:\n${vocabPrompt}`,
  ].join("\n");

  const resp = await withTimeout(
    audioAi.interactions.create({
      model: FALLBACK_AUDIO_MODEL,
      input: [
        { type: "audio", data: base64Audio, mime_type: mimeType },
        { type: "text", text: prompt },
      ],
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            corrected_transcript: { type: "string" },
            detected_language: { type: "string", enum: ["ta", "en", "tanglish", "unknown"] },
            corrections_made: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  from: { type: "string" },
                  to: { type: "string" },
                  reason: { type: "string" },
                },
                required: ["from", "to", "reason"],
              },
            },
            uncertain_spans: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  text: { type: "string" },
                  reason: { type: "string" },
                  critical: { type: "boolean" },
                },
                required: ["text", "reason", "critical"],
              },
            },
            audio_quality_notes: { type: "string" },
          },
          required: ["corrected_transcript", "detected_language", "corrections_made", "uncertain_spans"],
        },
      },
      store: false,
    }),
    30_000,
    signal
  );

  return safeParseJson<Pass2RawJson>(resp.output_text);
}

function validateIntentResult(raw: Partial<VoiceIntentResult> | null, fallbackText: string): VoiceIntentResult {
  const arrStr = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 30)
      : [];
  const numOrNull = (v: unknown): number | null => {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
    return null;
  };
  const validFormats = new Set(["excel", "csv", "json", "pdf", "summary", "none"]);
  const fmt = String(raw?.output_format || "none").toLowerCase();

  let targetUrl: string | null =
    typeof raw?.target_url === "string" && /^https?:\/\//i.test(raw.target_url.trim())
      ? raw.target_url.trim()
      : null;
  const targetSite = typeof raw?.target_site === "string" && raw.target_site.trim() ? raw.target_site.trim() : null;

  if (!targetUrl && targetSite) {
    const key = targetSite.toLowerCase();
    for (const [k, url] of Object.entries(KNOWN_SITE_URLS)) {
      if (key === k || key.includes(k)) {
        targetUrl = url;
        break;
      }
    }
  }

  const uncertainItems = Array.isArray(raw?.uncertain_items)
    ? raw!.uncertain_items
        .filter((u) => u && (u.field || u.question))
        .map((u) => ({
          field: String(u.field || "general").slice(0, 60),
          value: String(u.value || "").slice(0, 120),
          question: String(u.question || "Please clarify this value.").slice(0, 260),
          critical: Boolean(u.critical),
        }))
        .slice(0, 12)
    : [];

  const clarificationQuestions = arrStr(raw?.clarification_questions);
  const hasCritical = uncertainItems.some((u) => u.critical);
  const needsClarification = Boolean(raw?.needs_clarification || hasCritical || clarificationQuestions.length > 0);

  return {
    normalized_prompt: String(raw?.normalized_prompt || fallbackText).trim() || fallbackText,
    target_site: targetSite,
    target_url: targetUrl,
    objective: String(raw?.objective || fallbackText).trim().slice(0, 400),
    actions: arrStr(raw?.actions),
    search_keywords: arrStr(raw?.search_keywords),
    filters: arrStr(raw?.filters),
    max_price: numOrNull(raw?.max_price),
    min_price: numOrNull(raw?.min_price),
    quantity: numOrNull(raw?.quantity),
    required_fields: arrStr(raw?.required_fields),
    output_format: (validFormats.has(fmt) ? fmt : "none") as VoiceIntentResult["output_format"],
    constraints: arrStr(raw?.constraints),
    negative_instructions: arrStr(raw?.negative_instructions),
    uncertain_items: uncertainItems,
    needs_clarification: needsClarification,
    clarification_questions: clarificationQuestions,
    intent_summary: String(raw?.intent_summary || "").trim().slice(0, 300),
  };
}

export async function interpretVoiceIntent(options: {
  transcript: string;
  originalTranscript?: string;
  mode?: "task" | "additional_instruction";
  activeTaskContext?: string | null;
  customTerms?: Array<{ term: string; category?: string; hints?: string | null }>;
  uncertainSpans?: UncertainSpan[];
  signal?: AbortSignal;
}): Promise<VoiceIntentResult> {
  const mode = options.mode === "additional_instruction" ? "additional_instruction" : "task";
  const vocab = formatVocabularyForPrompt(options.customTerms || []);
  const uncertainNote =
    options.uncertainSpans && options.uncertainSpans.length > 0
      ? `\nUncertain spans flagged during audio verification:\n${options.uncertainSpans
          .map((u) => `- "${u.text}" (critical=${u.critical}): ${u.reason}`)
          .join("\n")}`
      : "";

  const systemGuidance =
    mode === "additional_instruction"
      ? "You interpret a voice-spoken Additional Instruction meant to guide an ALREADY RUNNING browser task in Z-Operator. Do NOT replace or drop the original task's main objective — produce a concise, crystal-clear English additional guidance sentence preserving every constraint and negation."
      : "You interpret a Tamil, English, or Chennai-style Tanglish spoken command for Z-Operator (an autonomous Playwright browser agent). Understand the ACTUAL user task intent rather than doing a literal word-for-word translation. Preserve EVERY single requirement, filter, price limit, quantity, output format, and NEGATIVE instruction (e.g., 'checkout pannathe' -> 'Do not checkout or pay'). Never guess ambiguous prices, quantities, website names, or negations — flag them in uncertain_items with critical: true and add a clear clarification question.";

  const prompt = [
    systemGuidance,
    mode === "additional_instruction" && options.activeTaskContext
      ? `\nACTIVE ORIGINAL TASK (preserve this objective):\n"""${options.activeTaskContext.slice(0, 800)}"""`
      : "",
    `\nUSER TRANSCRIPT:\n"""${options.transcript}"""`,
    options.originalTranscript && options.originalTranscript !== options.transcript
      ? `\nORIGINAL PASS 1 TRANSCRIPT:\n"""${options.originalTranscript}"""`
      : "",
    uncertainNote,
    `\nVOCABULARY & TANGLISH REFERENCE:\n${vocab}`,
    "\nReturn structured JSON. Omit max_price, min_price, and quantity when not explicitly mentioned in the speech — do NOT invent or guess numeric values. Use 0 only if explicitly spoken.",
  ]
    .filter(Boolean)
    .join("\n");

  const resp = await withTimeout(
    audioAi.interactions.create({
      model: INTENT_MODEL,
      input: prompt,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            normalized_prompt: {
              type: "string",
              description: "Clear, complete normalized English task prompt keeping every requirement and negation.",
            },
            target_site: { type: "string" },
            target_url: { type: "string" },
            objective: { type: "string" },
            actions: { type: "array", items: { type: "string" } },
            search_keywords: { type: "array", items: { type: "string" } },
            filters: { type: "array", items: { type: "string" } },
            max_price: { type: "number" },
            min_price: { type: "number" },
            quantity: { type: "integer" },
            required_fields: { type: "array", items: { type: "string" } },
            output_format: {
              type: "string",
              enum: ["excel", "csv", "json", "pdf", "summary", "none"],
            },
            constraints: { type: "array", items: { type: "string" } },
            negative_instructions: { type: "array", items: { type: "string" } },
            uncertain_items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  field: { type: "string" },
                  value: { type: "string" },
                  question: { type: "string" },
                  critical: { type: "boolean" },
                },
                required: ["field", "value", "question", "critical"],
              },
            },
            needs_clarification: { type: "boolean" },
            clarification_questions: { type: "array", items: { type: "string" } },
            intent_summary: { type: "string" },
          },
          required: [
            "normalized_prompt",
            "objective",
            "actions",
            "constraints",
            "negative_instructions",
            "output_format",
            "uncertain_items",
            "needs_clarification",
            "clarification_questions",
          ],
        },
      },
      store: false,
    }),
    25_000,
    options.signal
  );

  const parsed = safeParseJson<Partial<VoiceIntentResult>>(resp.output_text);
  return validateIntentResult(parsed, options.transcript);
}

export async function transcribeAndVerifyAudio(options: {
  audioBuffer: Buffer;
  rawMimeType?: string | null;
  durationMs?: number | null;
  mode?: "task" | "additional_instruction";
  activeTaskContext?: string | null;
  customTerms?: Array<{ term: string; category?: string; hints?: string | null }>;
  forcePass2?: boolean;
  skipIntent?: boolean;
  retainRecording?: boolean;
  signal?: AbortSignal;
}): Promise<VoiceTranscriptionPipelineResult & { retainedStoredName?: string | null }> {
  const totalStart = Date.now();
  if (!options.audioBuffer || options.audioBuffer.length === 0) {
    const err = new Error("Audio recording is empty. Please speak into your microphone and try again.");
    (err as { status?: number }).status = 400;
    throw err;
  }
  if (options.audioBuffer.length > MAX_AUDIO_BYTES) {
    const err = new Error("Audio recording exceeds the 15 MB limit. Try a shorter recording.");
    (err as { status?: number }).status = 413;
    throw err;
  }
  const normalizedMime = normalizeAudioMime(options.rawMimeType);
  if (!normalizedMime) {
    const err = new Error(
      `Unsupported audio format "${options.rawMimeType || "unknown"}". Supported formats: WebM, WAV, MP3, OGG, MP4/M4A, AAC, FLAC.`
    );
    (err as { status?: number }).status = 415;
    throw err;
  }

  // Stage original audio temporarily until Pass 1 + Pass 2 complete
  const tempFileName = `${crypto.randomUUID()}.${normalizedMime.ext}`;
  const tempPath = path.resolve(VOICE_TMP_DIR, tempFileName);
  if (!isInsideDir(tempPath, VOICE_TMP_DIR)) {
    throw new Error("Invalid temporary audio path.");
  }
  fs.writeFileSync(tempPath, options.audioBuffer);

  let tempDeleted = false;
  let retainedStoredName: string | null = null;
  const vocabPrompt = formatVocabularyForPrompt(options.customTerms || []);

  try {
    const base64Audio = options.audioBuffer.toString("base64");

    // PASS 1: Dedicated Gemini transcription model (with automatic fallback)
    const p1Start = Date.now();
    const pass1 = await runPass1Transcribe(base64Audio, normalizedMime.mimeType, vocabPrompt, options.signal);
    const pass1Ms = Date.now() - p1Start;

    if (!pass1.transcript) {
      throw new Error("No clear speech was detected in the recording. Please try again closer to the microphone.");
    }

    // Gate Pass 2 so simple clean transcripts avoid unnecessary API calls
    const gate = shouldRunPass2(pass1.transcript, options.customTerms || [], Boolean(options.forcePass2));
    let correctedTranscript = pass1.transcript;
    let pass2Model: string | null = null;
    let pass2Ms = 0;
    let detectedLanguage = detectTranscriptLanguage(pass1.transcript);
    let corrections: VoiceCorrection[] = [];
    let uncertainSpans: UncertainSpan[] = [];
    let qualityNotes: string | null = null;

    if (gate.run) {
      const p2Start = Date.now();
      try {
        const verified = await runPass2Verify(
          base64Audio,
          normalizedMime.mimeType,
          pass1.transcript,
          vocabPrompt,
          options.signal
        );
        pass2Ms = Date.now() - p2Start;
        if (verified && typeof verified.corrected_transcript === "string" && verified.corrected_transcript.trim()) {
          correctedTranscript = verified.corrected_transcript.trim();
          pass2Model = FALLBACK_AUDIO_MODEL;
          const dl = String(verified.detected_language || "").toLowerCase();
          if (dl === "ta" || dl === "en" || dl === "tanglish") {
            detectedLanguage = dl;
          }
          if (Array.isArray(verified.corrections_made)) {
            corrections = verified.corrections_made
              .filter((c) => c && c.from && c.to && c.from !== c.to)
              .map((c) => ({
                from: String(c.from).slice(0, 120),
                to: String(c.to).slice(0, 120),
                reason: String(c.reason || "").slice(0, 200),
              }))
              .slice(0, 25);
          }
          if (Array.isArray(verified.uncertain_spans)) {
            uncertainSpans = verified.uncertain_spans
              .filter((u) => u && u.text)
              .map((u) => ({
                text: String(u.text).slice(0, 120),
                reason: String(u.reason || "Unclear in audio").slice(0, 200),
                critical: Boolean(u.critical),
              }))
              .slice(0, 15);
          }
          if (typeof verified.audio_quality_notes === "string" && verified.audio_quality_notes.trim()) {
            qualityNotes = verified.audio_quality_notes.trim().slice(0, 240);
          }
        }
      } catch (err) {
        // Keep Pass 1 result honestly if Pass 2 fails transiently, and flag user to review
        pass2Ms = Date.now() - p2Start;
        qualityNotes = `Pass 2 audio verification skipped due to temporary error (${classifyGeminiVoiceError(err).code}). Please double-check technical terms, prices, and negations.`;
      }
    }

    // Intent interpretation (unless explicitly skipped)
    let intent: VoiceIntentResult | null = null;
    let intentMs = 0;
    if (!options.skipIntent) {
      const iStart = Date.now();
      try {
        intent = await interpretVoiceIntent({
          transcript: correctedTranscript,
          originalTranscript: pass1.transcript,
          mode: options.mode,
          activeTaskContext: options.activeTaskContext,
          customTerms: options.customTerms,
          uncertainSpans,
          signal: options.signal,
        });
      } catch (err) {
        const info = classifyGeminiVoiceError(err);
        intent = validateIntentResult(
          {
            normalized_prompt: correctedTranscript,
            objective: correctedTranscript,
            needs_clarification: true,
            clarification_questions: [
              `Automatic intent analysis failed (${info.code}). Review and edit the task prompt manually before launching.`,
            ],
          },
          correctedTranscript
        );
      }
      intentMs = Date.now() - iStart;
    }

    // Optionally retain audio only if explicitly opted in by the user
    if (options.retainRecording) {
      const keptName = `${crypto.randomUUID()}.${normalizedMime.ext}`;
      const keptPath = path.resolve(VOICE_RETAINED_DIR, keptName);
      if (isInsideDir(keptPath, VOICE_RETAINED_DIR)) {
        fs.copyFileSync(tempPath, keptPath);
        retainedStoredName = keptName;
      }
    }

    return {
      pass1_transcript: pass1.transcript,
      corrected_transcript: correctedTranscript,
      pass1_model: pass1.model,
      pass2_model: pass2Model,
      pass2_ran: Boolean(pass2Model),
      pass2_reason: gate.reason,
      used_fallback: pass1.usedFallback,
      detected_language: detectedLanguage,
      corrections_made: corrections,
      uncertain_spans: uncertainSpans,
      audio_quality_notes: qualityNotes,
      intent,
      timings_ms: {
        pass1_ms: pass1Ms,
        pass2_ms: pass2Ms,
        intent_ms: intentMs,
        total_ms: Date.now() - totalStart,
      },
      audio_retained: Boolean(retainedStoredName),
      temp_audio_deleted: true,
      mime_type: normalizedMime.mimeType,
      size_bytes: options.audioBuffer.length,
      duration_ms: options.durationMs ?? null,
      retainedStoredName,
    };
  } catch (err) {
    const info = classifyGeminiVoiceError(err);
    const wrapped = new Error(info.message);
    (wrapped as { status?: number; code?: string }).status = info.status;
    (wrapped as { status?: number; code?: string }).code = info.code;
    throw wrapped;
  } finally {
    // Always delete temporary staged recording once processing ends
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
        tempDeleted = true;
      }
    } catch {
      tempDeleted = false;
    }
    void tempDeleted;
  }
}
