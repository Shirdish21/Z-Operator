import React, { useEffect, useState } from "react";
import { fetchProtectedBlobUrl } from "../api.js";

export default function AuthImage({
  src,
  base64,
  alt = "Browser screenshot",
  className = "",
  onClick,
}) {
  const [blobUrl, setBlobUrl] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (base64) {
      setBlobUrl(null);
      setFailed(false);
      return;
    }
    if (!src) {
      setBlobUrl(null);
      return;
    }
    let active = true;
    let createdUrl = null;
    setFailed(false);

    fetchProtectedBlobUrl(src)
      .then((url) => {
        if (!active) {
          URL.revokeObjectURL(url);
          return;
        }
        createdUrl = url;
        setBlobUrl(url);
      })
      .catch(() => {
        if (active) setFailed(true);
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [src, base64]);

  const effectiveSrc = base64 ? `data:image/png;base64,${base64}` : blobUrl;

  if (failed || (!base64 && !src)) {
    return null;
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
      className={className}
    />
  );
}
