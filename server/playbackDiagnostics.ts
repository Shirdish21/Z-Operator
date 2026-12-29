import type { Page, Request, Response } from "playwright-core";
import type {
  PlaybackDiagnosticsRecord,
  PlaybackEventSample,
  PlaybackSample,
} from "./types.ts";

const MAX_FAILED_REQUESTS = 30;
const MAX_CONSOLE_ERRORS = 25;
const MAX_EVENTS = 60;

/**
 * Strips query strings, fragments, and credentials from URLs before recording diagnostics
 * so signed media URLs, tokens, or sensitive parameters are never persisted.
 */
export function sanitizeDiagnosticUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `${parsed.protocol}//[redacted]`;
    }
    return `${parsed.origin}${parsed.pathname}`.slice(0, 220);
  } catch {
    return "[invalid-url]";
  }
}

export function isVideoPlaybackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (host.includes("youtube.com") || host === "youtu.be") {
      return path === "/watch" || path.startsWith("/shorts/") || path.startsWith("/embed/") || host === "youtu.be";
    }
    if (host.includes("vimeo.com") || host.includes("dailymotion.com")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isMediaPlaybackRequest(instruction: string, url?: string | null): boolean {
  const lower = String(instruction || "").toLowerCase();
  const playbackVerb = /\b(play|watch|stream|resume|open.*video|put on|listen to)\b/i.test(lower);
  const mediaNoun = /\b(youtube|video|song|music|movie|trailer|clip|podcast|shorts|stream|mv)\b/i.test(lower);
  if (playbackVerb && mediaNoun) return true;
  if (playbackVerb && url && isVideoPlaybackUrl(url)) return true;
  return false;
}

export interface AttachedPlaybackMonitor {
  failedRequests: PlaybackDiagnosticsRecord["failed_requests"];
  consoleErrors: string[];
  detach: () => void;
}

export async function attachPlaybackMonitor(page: Page): Promise<AttachedPlaybackMonitor> {
  const failedRequests: PlaybackDiagnosticsRecord["failed_requests"] = [];
  const consoleErrors: string[] = [];

  const onRequestFailed = (req: Request) => {
    const errText = req.failure()?.errorText || "failed";
    if (errText.includes("ERR_ABORTED")) return;
    const type = req.resourceType();
    if (type !== "media" && type !== "xhr" && type !== "fetch" && type !== "document" && type !== "other") {
      return;
    }
    failedRequests.push({
      method: req.method(),
      origin_path: sanitizeDiagnosticUrl(req.url()),
      status: null,
      error: errText.slice(0, 120),
      timestamp: new Date().toISOString(),
    });
    if (failedRequests.length > MAX_FAILED_REQUESTS) failedRequests.shift();
  };

  const onResponse = (res: Response) => {
    try {
      if (res.status() < 400) return;
      const req = res.request();
      const type = req.resourceType();
      if (type !== "media" && type !== "xhr" && type !== "fetch" && type !== "document") return;
      failedRequests.push({
        method: req.method(),
        origin_path: sanitizeDiagnosticUrl(req.url()),
        status: res.status(),
        error: `HTTP ${res.status()}`,
        timestamp: new Date().toISOString(),
      });
      if (failedRequests.length > MAX_FAILED_REQUESTS) failedRequests.shift();
    } catch {
      // ignore closed page races
    }
  };

  const onConsole = (msg: { type: () => string; text: () => string }) => {
    if (msg.type() !== "error") return;
    const text = msg.text().slice(0, 240);
    if (!text) return;
    consoleErrors.push(text);
    if (consoleErrors.length > MAX_CONSOLE_ERRORS) consoleErrors.shift();
  };

  page.on("requestfailed", onRequestFailed);
  page.on("response", onResponse);
  page.on("console", onConsole);

  // Install passive HTML5 media event recorder (stringified to avoid tsx __name injection)
  await page
    .evaluate(`(() => {
      if (window.__zopPlaybackEventsInstalled) return;
      window.__zopPlaybackEventsInstalled = true;
      window.__zopPlaybackEvents = [];
      var types = ["waiting", "stalled", "playing", "pause", "error", "ended", "timeupdate"];
      var lastTimeUpdate = 0;
      var record = function (ev) {
        var target = ev.target;
        if (!target || target.tagName !== "VIDEO") return;
        if (ev.type === "timeupdate") {
          var now = Date.now();
          if (now - lastTimeUpdate < 1000) return;
          lastTimeUpdate = now;
        }
        window.__zopPlaybackEvents.push({
          type: ev.type,
          current_time: Number(target.currentTime || 0),
          ready_state: Number(target.readyState || 0),
          network_state: Number(target.networkState || 0),
          timestamp: new Date().toISOString(),
        });
        if (window.__zopPlaybackEvents.length > ${MAX_EVENTS}) {
          window.__zopPlaybackEvents.shift();
        }
      };
      for (var i = 0; i < types.length; i++) {
        document.addEventListener(types[i], record, true);
      }
    })()`)
    .catch(() => {});

  return {
    failedRequests,
    consoleErrors,
    detach: () => {
      page.off("requestfailed", onRequestFailed);
      page.off("response", onResponse);
      page.off("console", onConsole);
    },
  };
}

export async function capturePlaybackSample(page: Page): Promise<{
  sample: PlaybackSample;
  events: PlaybackEventSample[];
  codecSupport: Record<string, string>;
  gpuRenderer: string | null;
}> {
  const raw = await page.evaluate(`(() => {
    var video = document.querySelector("video");
    var ytReason = document.querySelector(".ytp-error-content-wrap-reason, .ytp-error-content-wrap-subreason, #error-screen #reason, #player-error-message-container");
    var ytErrorText = ytReason && ytReason.textContent ? ytReason.textContent.trim().slice(0, 300) : null;
    if (!ytErrorText) {
      var bodyText = (document.body && document.body.innerText) ? document.body.innerText : "";
      if (/Something went wrong\\.?\\s*Refresh or try again later/i.test(bodyText)) {
        ytErrorText = "Something went wrong. Refresh or try again later.";
      }
    }

    var buffered = [];
    if (video && video.buffered) {
      for (var i = 0; i < Math.min(video.buffered.length, 10); i++) {
        buffered.push({
          start: Number(video.buffered.start(i).toFixed(2)),
          end: Number(video.buffered.end(i).toFixed(2)),
        });
      }
    }

    var codecs = {};
    try {
      var probe = document.createElement("video");
      codecs.h264 = probe.canPlayType('video/mp4; codecs="avc1.42E01E"') || "no";
      codecs.vp9 = probe.canPlayType('video/webm; codecs="vp9"') || "no";
      codecs.av1 = probe.canPlayType('video/mp4; codecs="av01.0.05M.08"') || "no";
      codecs.aac = probe.canPlayType('audio/mp4; codecs="mp4a.40.2"') || "no";
      codecs.opus = probe.canPlayType('audio/webm; codecs="opus"') || "no";
    } catch (e) {}

    var gpu = null;
    try {
      var canvas = document.createElement("canvas");
      var gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
      if (gl) {
        var ext = gl.getExtension("WEBGL_debug_renderer_info");
        if (ext) gpu = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "");
      }
    } catch (e) {}

    var events = Array.isArray(window.__zopPlaybackEvents) ? window.__zopPlaybackEvents.slice(-${MAX_EVENTS}) : [];
    var errObj = video && video.error ? video.error : null;

    return {
      sample: {
        captured_at: new Date().toISOString(),
        url: location.href,
        video_present: Boolean(video),
        paused: video ? Boolean(video.paused) : true,
        ended: video ? Boolean(video.ended) : false,
        muted: video ? Boolean(video.muted) : false,
        current_time: video ? Number((video.currentTime || 0).toFixed(3)) : 0,
        duration: video && Number.isFinite(video.duration) ? Number(video.duration.toFixed(3)) : null,
        ready_state: video ? Number(video.readyState || 0) : 0,
        network_state: video ? Number(video.networkState || 0) : 0,
        buffered_ranges: buffered,
        error_code: errObj ? Number(errObj.code || 0) : null,
        error_message: errObj ? String(errObj.message || "").slice(0, 200) : null,
        youtube_error_text: ytErrorText,
      },
      events: events,
      codecSupport: codecs,
      gpuRenderer: gpu,
    };
  })()`);

  return raw as {
    sample: PlaybackSample;
    events: PlaybackEventSample[];
    codecSupport: Record<string, string>;
    gpuRenderer: string | null;
  };
}

export async function attemptPlaybackStart(page: Page): Promise<boolean> {
  try {
    const clicked = await page.evaluate(`(() => {
      var video = document.querySelector("video");
      if (!video) return false;
      if (!video.paused && !video.ended) return true;
      var playBtn = document.querySelector(".ytp-play-button, .ytp-large-play-button, button[aria-label='Play']");
      if (playBtn && playBtn instanceof HTMLElement) {
        playBtn.click();
        return true;
      }
      var p = video.play();
      if (p && typeof p.catch === "function") p.catch(function () {});
      return true;
    })()`);
    return Boolean(clicked);
  } catch {
    return false;
  }
}

export interface VerifyPlaybackOptions {
  taskId: string;
  attemptNumber?: number;
  browserVersion?: string | null;
  observationWindowMs?: number;
  pollIntervalMs?: number;
  maxRecoveryAttempts?: number;
  minAdvanceSeconds?: number;
  autoStartIfPaused?: boolean;
}

/**
 * Genuinely verifies video playback by observing currentTime advancement over multiple
 * timed snapshots, checking HTML5 media errors, YouTube player error overlays, buffering,
 * failed network requests, and attempting bounded recovery before failing honestly.
 */
export async function verifyVideoPlayback(
  page: Page,
  options: VerifyPlaybackOptions
): Promise<PlaybackDiagnosticsRecord> {
  const startedAt = new Date().toISOString();
  const windowMs = Math.max(800, Math.min(options.observationWindowMs ?? 6_000, 30_000));
  const pollMs = Math.max(250, Math.min(options.pollIntervalMs ?? 1_200, 5_000));
  const maxRecoveries = Math.max(0, Math.min(options.maxRecoveryAttempts ?? 2, 3));
  const minAdvance = options.minAdvanceSeconds ?? 0.5;
  let monitor = await attachPlaybackMonitor(page);

  const samples: PlaybackSample[] = [];
  let events: PlaybackEventSample[] = [];
  let codecSupport: Record<string, string> = {};
  let gpuRenderer: string | null = null;
  let recoveryAttempts = 0;

  try {
    let initial = await capturePlaybackSample(page);
    samples.push(initial.sample);
    events = initial.events;
    codecSupport = initial.codecSupport;
    gpuRenderer = initial.gpuRenderer;

    if (!initial.sample.video_present) {
      return {
        task_id: options.taskId,
        attempt_number: options.attemptNumber ?? 1,
        url: initial.sample.url,
        verified: false,
        status: "no_video",
        observation_window_ms: 0,
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        advance_seconds: 0,
        recovery_attempts: 0,
        summary: "No HTML5 video element found on the page.",
        codec_support: codecSupport,
        browser_version: options.browserVersion ?? null,
        gpu_renderer: gpuRenderer,
        samples,
        events,
        failed_requests: monitor.failedRequests,
        console_errors: monitor.consoleErrors,
      };
    }

    if (options.autoStartIfPaused !== false && initial.sample.paused && !initial.sample.ended) {
      await attemptPlaybackStart(page);
      await page.waitForTimeout(350);
    }

    const startTime = Date.now();
    let baselineTime = initial.sample.current_time;
    let maxTimeSeen = initial.sample.current_time;

    while (Date.now() - startTime < windowMs) {
      await page.waitForTimeout(pollMs);
      const snap = await capturePlaybackSample(page);
      samples.push(snap.sample);
      events = snap.events;
      codecSupport = snap.codecSupport;
      gpuRenderer = snap.gpuRenderer;

      const s = snap.sample;
      if (s.current_time > maxTimeSeen) {
        maxTimeSeen = s.current_time;
      }

      // Fatal YouTube or HTML5 media error detected
      if (s.youtube_error_text || s.error_code) {
        if (recoveryAttempts < maxRecoveries) {
          recoveryAttempts++;
          // Single bounded reload/retry on transient stream error
          if (recoveryAttempts === 1) {
            await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
            await page.waitForTimeout(600);
            monitor.detach();
            monitor = await attachPlaybackMonitor(page);
            await attemptPlaybackStart(page);
            baselineTime = 0;
            maxTimeSeen = 0;
            continue;
          }
          await attemptPlaybackStart(page);
          continue;
        }

        const errLabel = s.youtube_error_text
          ? `Player error: ${s.youtube_error_text}`
          : `Media error code ${s.error_code}${s.error_message ? ` (${s.error_message})` : ""}`;
        return {
          task_id: options.taskId,
          attempt_number: options.attemptNumber ?? 1,
          url: s.url,
          verified: false,
          status: "needs_user_action",
          observation_window_ms: Date.now() - startTime,
          started_at: startedAt,
          completed_at: new Date().toISOString(),
          advance_seconds: Number((maxTimeSeen - baselineTime).toFixed(3)),
          recovery_attempts: recoveryAttempts,
          summary: `${errLabel}. Recovery failed after ${recoveryAttempts} attempt(s).`,
          codec_support: codecSupport,
          browser_version: options.browserVersion ?? null,
          gpu_renderer: gpuRenderer,
          samples,
          events,
          failed_requests: monitor.failedRequests,
          console_errors: monitor.consoleErrors,
        };
      }

      // Unexpected pause mid-verification -> bounded recovery attempt
      if (s.paused && !s.ended && recoveryAttempts < maxRecoveries) {
        recoveryAttempts++;
        await attemptPlaybackStart(page);
      }
    }

    const last = samples[samples.length - 1];
    const advance = Number((maxTimeSeen - baselineTime).toFixed(3));
    const finishedNaturally =
      last.ended && last.duration !== null && last.current_time >= Math.max(0, last.duration - 1.5);
    const verified =
      !last.youtube_error_text &&
      !last.error_code &&
      ((advance >= minAdvance && !last.paused) || finishedNaturally);

    let status: PlaybackDiagnosticsRecord["status"] = "verified";
    let summary = `Playback verified: currentTime advanced by ${advance.toFixed(2)}s (now ${last.current_time.toFixed(2)}s${last.duration ? ` / ${last.duration.toFixed(2)}s` : ""}).`;

    if (!verified) {
      if (last.youtube_error_text || last.error_code) {
        status = "error";
        summary = last.youtube_error_text || `Media error code ${last.error_code}`;
      } else if (last.paused && !last.ended) {
        status = "needs_user_action";
        summary = `Video stopped or stayed paused at ${last.current_time.toFixed(2)}s before verification completed (advanced ${advance.toFixed(2)}s).`;
      } else if (last.ready_state < 3 && advance < minAdvance) {
        status = "buffering";
        summary = `Video appears stuck buffering at ${last.current_time.toFixed(2)}s (readyState=${last.ready_state}, networkState=${last.network_state}).`;
      } else {
        status = "failed";
        summary = `Video currentTime only advanced ${advance.toFixed(2)}s (required >= ${minAdvance.toFixed(2)}s).`;
      }
    }

    return {
      task_id: options.taskId,
      attempt_number: options.attemptNumber ?? 1,
      url: last.url,
      verified,
      status,
      observation_window_ms: Date.now() - startTime,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      advance_seconds: advance,
      recovery_attempts: recoveryAttempts,
      summary,
      codec_support: codecSupport,
      browser_version: options.browserVersion ?? null,
      gpu_renderer: gpuRenderer,
      samples,
      events,
      failed_requests: monitor.failedRequests,
      console_errors: monitor.consoleErrors,
    };
  } finally {
    monitor.detach();
  }
}
