import "dotenv/config";
import { GoogleGenAI } from "@google/genai";
import { transcribeAndVerifyAudio } from "../server/voice.ts";

const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: { headers: { "User-Agent": "aistudio-build" } },
});

interface TestCase {
  id: string;
  category: string;
  speechText: string;
  voiceLang: string;
  speechStyle?: string;
  addNoise?: boolean;
  mode?: "task" | "additional_instruction";
  expectSite?: string;
  expectMaxPrice?: number;
  expectQuantity?: number;
  expectOutput?: "excel" | "csv" | "json" | "pdf" | "summary" | "none";
  expectNegation?: boolean;
  expectKeywords?: string[];
}

const CASES: TestCase[] = [
  {
    id: "chennai_tanglish_shop",
    category: "Chennai-style Tanglish",
    speechText: "Amazon la 1000 roobai kulla wireless mouse thedi top 3 ratings Excel la export pannu, checkout pannathe.",
    voiceLang: "ta-IN",
    expectSite: "amazon",
    expectMaxPrice: 1000,
    expectQuantity: 3,
    expectOutput: "excel",
    expectNegation: true,
    expectKeywords: ["wireless mouse"],
  },
  {
    id: "tanglish_tech_mixed",
    category: "Mixed-language technical",
    speechText: "Playwright and Chromium use panni quotes dot toscrape dot com open pannunga, DOM inspect panni CSV report kodu.",
    voiceLang: "ta-IN",
    expectSite: "quotes",
    expectOutput: "csv",
    expectKeywords: ["Playwright", "Chromium", "DOM"],
  },
  {
    id: "english_fast_ecommerce",
    category: "Fast English technical/ecommerce",
    speechText: "Open Flipkart, search Bluetooth earbuds under 2000 rupees, collect top 5 name, price, and rating, export to Excel, do not add to cart.",
    voiceLang: "en-IN",
    speechStyle: "Fast conversational pace",
    expectSite: "flipkart",
    expectMaxPrice: 2000,
    expectQuantity: 5,
    expectOutput: "excel",
    expectNegation: true,
  },
  {
    id: "tamil_heavy",
    category: "Tamil-heavy instruction",
    speechText: "ஜெப்டோவில் ஐந்து கிலோ அரிசி விலை பார்த்து, ஐநூறு ரூபாய்க்கு கீழே உள்ளதை மட்டும் சொல்லுங்கள், வாங்க வேண்டாம்.",
    voiceLang: "ta-IN",
    expectSite: "zepto",
    expectMaxPrice: 500,
    expectNegation: true,
  },
  {
    id: "noisy_short_command",
    category: "Short command + background noise",
    speechText: "Check Gemini API status on example.com",
    voiceLang: "en-IN",
    addNoise: true,
    expectSite: "example",
  },
  {
    id: "additional_instruction_tanglish",
    category: "Additional instruction (Tanglish)",
    speechText: "Black color mattum paaru, rating 4 star mela irukkanum, buy pannathe.",
    voiceLang: "ta-IN",
    mode: "additional_instruction",
    expectNegation: true,
  },
];

function addSimpleWhiteNoiseToWav(wavBuf: Buffer, amp = 900): Buffer {
  // Minimal 44-byte PCM16 WAV noise injection (realistic mild room hiss)
  if (wavBuf.length <= 44) return wavBuf;
  const out = Buffer.from(wavBuf);
  for (let i = 44; i + 1 < out.length; i += 2) {
    const sample = out.readInt16LE(i);
    const noise = Math.round((Math.random() * 2 - 1) * amp);
    const mixed = Math.max(-32768, Math.min(32767, sample + noise));
    out.writeInt16LE(mixed, i);
  }
  return out;
}

function tokenOverlapScore(ref: string, hyp: string): number {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter(Boolean);
  const rSet = new Set(norm(ref));
  const hSet = new Set(norm(hyp));
  if (rSet.size === 0) return 1;
  let hits = 0;
  for (const tok of rSet) {
    if (hSet.has(tok)) hits++;
  }
  return hits / rSet.size;
}

async function synthesizeCase(tc: TestCase): Promise<{ buf: Buffer; mime: string }> {
  const resp = await audioAi.interactions.create({
    model: "gemini-3.8-flash-lite-tts",
    input: [
      {
        type: "text",
        text: tc.speechText,
        ...(tc.speechStyle
          ? { annotations: [{ type: "speech_metadata", style: tc.speechStyle }] }
          : {}),
      },
    ],
    response_format: { type: "audio" },
    generation_config: { speech_config: [{ language: tc.voiceLang, voice: "Kore" }] },
    store: false,
  });
  const audio = resp.output_audio;
  if (!audio?.data) {
    throw new Error(`TTS returned no audio for ${tc.id}`);
  }
  let buf = Buffer.from(audio.data, "base64");
  if (tc.addNoise) {
    buf = addSimpleWhiteNoiseToWav(buf, 1100);
  }
  return { buf, mime: audio.mime_type || "audio/wav" };
}

async function main() {
  console.log("=== Z-Operator Voice Intelligence Real-Audio Evaluation ===");
  let intentChecksTotal = 0;
  let intentChecksPassed = 0;
  let overlapSum = 0;

  for (const tc of CASES) {
    try {
      const { buf, mime } = await synthesizeCase(tc);
      const res = await transcribeAndVerifyAudio({
        audioBuffer: buf,
        rawMimeType: mime,
        mode: tc.mode || "task",
        activeTaskContext:
          tc.mode === "additional_instruction"
            ? "Search for running shoes on Amazon and collect top 3 options."
            : null,
        retainRecording: false,
      });

      const overlap = tokenOverlapScore(tc.speechText, res.corrected_transcript);
      overlapSum += overlap;

      const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
      if (tc.expectSite) {
        const siteVal = `${res.intent?.target_site || ""} ${res.intent?.target_url || ""} ${res.intent?.normalized_prompt || ""}`.toLowerCase();
        checks.push({
          name: "site",
          ok: siteVal.includes(tc.expectSite.toLowerCase()),
          detail: `got=${res.intent?.target_site || res.intent?.target_url || "none"}`,
        });
      }
      if (typeof tc.expectMaxPrice === "number") {
        checks.push({
          name: "max_price",
          ok: res.intent?.max_price === tc.expectMaxPrice,
          detail: `expected=${tc.expectMaxPrice}, got=${res.intent?.max_price}`,
        });
      }
      if (typeof tc.expectQuantity === "number") {
        checks.push({
          name: "quantity",
          ok: res.intent?.quantity === tc.expectQuantity,
          detail: `expected=${tc.expectQuantity}, got=${res.intent?.quantity}`,
        });
      }
      if (tc.expectOutput) {
        checks.push({
          name: "output_format",
          ok: res.intent?.output_format === tc.expectOutput,
          detail: `expected=${tc.expectOutput}, got=${res.intent?.output_format}`,
        });
      }
      if (tc.expectNegation) {
        const hasNeg =
          (res.intent?.negative_instructions?.length || 0) > 0 ||
          /\b(do not|don't|without|never|avoid)\b/i.test(res.intent?.normalized_prompt || "");
        checks.push({
          name: "negation",
          ok: hasNeg,
          detail: JSON.stringify(res.intent?.negative_instructions || []),
        });
      }

      for (const c of checks) {
        intentChecksTotal++;
        if (c.ok) intentChecksPassed++;
      }

      console.log(`\n[${tc.id}] (${tc.category})`);
      console.log(`  Ref       : ${tc.speechText}`);
      console.log(`  Pass 1    : ${res.pass1_transcript} [${res.pass1_model}, ${res.timings_ms.pass1_ms}ms]`);
      console.log(`  Corrected : ${res.corrected_transcript} [pass2=${res.pass2_ran}, ${res.timings_ms.pass2_ms}ms, lang=${res.detected_language}]`);
      console.log(`  Intent    : ${res.intent?.normalized_prompt}`);
      console.log(`  Overlap   : ${(overlap * 100).toFixed(1)}%`);
      console.log(
        `  Checks    : ${checks.map((c) => `${c.name}=${c.ok ? "PASS" : "FAIL"} (${c.detail})`).join(" | ")}`
      );
      if (res.corrections_made.length > 0) {
        console.log(`  Fixes     : ${res.corrections_made.map((f) => `${f.from}->${f.to}`).join(", ")}`);
      }
      if (res.uncertain_spans.length > 0) {
        console.log(`  Uncertain : ${res.uncertain_spans.map((u) => u.text).join(", ")}`);
      }
    } catch (err) {
      console.log(`\n[${tc.id}] ERROR:`, err instanceof Error ? err.message : err);
    }
  }

  console.log("\n=== SUMMARY ===");
  console.log(`Avg Token Overlap (Ref vs Corrected): ${((overlapSum / CASES.length) * 100).toFixed(1)}%`);
  console.log(
    `Intent Checks Passed: ${intentChecksPassed}/${intentChecksTotal} (${
      intentChecksTotal ? ((intentChecksPassed / intentChecksTotal) * 100).toFixed(1) : "0"
    }%)`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
