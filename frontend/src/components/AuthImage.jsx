import React, { useEffect, useRef, useState } from "react";
import { ImageOff, RefreshCw } from "lucide-react";
import { fetchProtectedBlobWithMeta } from "../api.js";

function normalizeBase64Src(base64) {
  if (!base64 || typeof base64 !== "string") return null;
  if (base64.startsWith("data:")) return base64;
  if (base64.startsWith("/9j/")) return `data:image/jpeg;base64,${base64}`;
  if (base64.startsWith("UklGR")) return `data:image/webp;base64,${base64}`;
  return `data:image/png;base64,${base64}`;
}

export default function AuthImage({
  src,
  base64,
  alt = "Browser screenshot",
  className = "",
  onClick,
  compact = false,
  onStatusChange,
}) {
  const [blobUrl, setBlobUrl] = useState(null);
  const [errorInfo, setErrorInfo] = useState(null);
  const [retryCount, setRetryCount] = useState(0);
  const statusCbRef = useRef(onStatusChange);
  statusCbRef.current = onStatusChange;

  const inlineSrc = normalizeBase64Src(base64);

  useEffect(() => {
    if (inlineSrc) {
      setBlobUrl(null);
      setErrorInfo(null);
      statusCbRef.current?.("loaded", { source: "live_stream" });
      return;
    }
    if (!src) {
      setBlobUrl(null);
      setErrorInfo({ status: 404, errorKind: "not_found", message: "No screenshot path recorded." });
      statusCbRef.current?.("missing", null);
      return;
    }

    let active = true;
    let createdUrl = null;
    let retryTimer = null;
    setBlobUrl(null);
    setErrorInfo(null);
    statusCbRef.current?.("loading", null);

    const attemptLoad = (attempt) => {
      fetchProtectedBlobWithMeta(src)
        .then(({ url, meta }) => {
          if (!active) {
            URL.revokeObjectURL(url);
            return;
          }
          createdUrl = url;
          setBlobUrl(url);
          setErrorInfo(null);
          statusCbRef.current?.("loaded", meta);
        })
        .catch((err) => {
          if (!active) return;
          const status = err?.status || 0;
          const errorKind = err?.errorKind || "";
          const isTransient = status === 0 || status >= 500;
          if (isTransient && attempt < 1) {
            retryTimer = setTimeout(() => {
              if (active) attemptLoad(attempt + 1);
            }, 600);
            return;
          }
          setErrorInfo({
            status,
            errorKind,
            message: err?.message || "Screenshot unavailable.",
          });
          statusCbRef.current?.(status === 404 ? "missing" : "error", {
            errorStatus: status,
            errorKind,
            errorMessage: err?.message || "Screenshot unavailable.",
          });
        });
    };

    attemptLoad(0);

    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [src, inlineSrc, retryCount]);

  const effectiveSrc = inlineSrc || blobUrl;

  if (errorInfo) {
    const isMissing = errorInfo.status === 404;
    const isIncomplete = errorInfo.status === 409 || errorInfo.errorKind === "incomplete";
    const isCorrupted = errorInfo.status === 422 || errorInfo.errorKind === "corrupted";
    const isQuota = errorInfo.status === 429 || errorInfo.errorKind === "quota_exceeded";

    if (compact) {
      return (
        <div
          className={`flex flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-[#525252]/50 bg-[#000000]/60 px-2 text-center text-[10px] text-[#A3A3A3] ${className}`}
          title={errorInfo.message}
        >
          <ImageOff className="h-3.5 w-3.5 text-[#737373]" />
          <span className="leading-tight">
            {isIncomplete
              ? "Incomplete upload"
              : isCorrupted
                ? "Corrupted image"
                : isQuota
                  ? "Quota limited"
                  : isMissing
                    ? "Unavailable"
                    : "Load failed"}
          </span>
        </div>
      );
    }

    let heading = errorInfo.message;
    let hint = "You can retry loading this screenshot.";
    if (isIncomplete) {
      hint = "Some Cloud Firestore chunks for this screenshot were incomplete. Re-sync from the task workspace or retry.";
    } else if (isCorrupted) {
      hint = "SHA-256 integrity validation failed during Cloud Firestore reconstruction.";
    } else if (isQuota) {
      hint = "Cloud Firestore free-tier quota was reached while fetching chunks. Retry shortly.";
    } else if (isMissing) {
      heading = "Screenshot not found in local cache or Cloud Firestore.";
      hint = errorInfo.message || "Sign in with Google if this screenshot was captured in another session.";
    }

    return (
      <div
        className={`flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[#525252]/50 bg-[#000000]/60 px-4 py-8 text-center text-xs text-[#A3A3A3] ${className}`}
      >
        <ImageOff className="h-5 w-5 text-[#737373]" />
        <p className="max-w-md text-[#D4D4D4]">{heading}</p>
        <p className="max-w-md text-[11px] text-[#737373]">{hint}</p>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setRetryCount((c) => c + 1);
          }}
          className="btn-secondary mt-1 inline-flex items-center gap-1.5 px-3 py-1 text-[11px]"
        >
          <RefreshCw className="h-3 w-3" />
          Retry
        </button>
      </div>
    );
  }

  if (!effectiveSrc) {
    return (
      <div
        className={`flex items-center justify-center rounded-xl border border-[#525252]/40 bg-[#000000]/60 text-xs text-[#A3A3A3] ${className}`}
      >
        Loading screenshot...
      </div>
    );
  }

  return (
    <img
      src={effectiveSrc}
      alt={alt}
      onClick={onClick}
      onError={() => {
        if (!inlineSrc) {
          setErrorInfo({ status: 0, message: "Browser failed to decode screenshot." });
          statusCbRef.current?.("error", null);
        }
      }}
      className={className}
    />
  );
}
