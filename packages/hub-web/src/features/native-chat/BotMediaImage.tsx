import { useEffect, useState } from "react";
import { ImageOff } from "lucide-react";
import {
  authHeaders,
  credentialsMode,
  getDashboardBearerToken,
} from "@/lib/auth-api";

export interface BotMediaImageProps {
  url: string;
  alt: string;
  className?: string;
  loading?: "lazy" | "eager";
}

function resolveMediaUrl(url: string): string {
  if (
    url.startsWith("/api/") &&
    typeof window !== "undefined" &&
    window.location.protocol === "file:"
  ) {
    return `http://localhost:9900${url}`;
  }
  return url;
}

/**
 * Dual-auth safe media image renderer (`contract/multimodal-image-input-v1`):
 *   - Cookie mode (`!getDashboardBearerToken()`): renders `<img src={resolvedUrl} />` directly
 *     for native browser caching and zero overhead.
 *   - Bearer token mode: fetches via `Authorization: Bearer ...` header -> `ObjectURL`,
 *     never appending tokens into URL query strings, and revokes ObjectURL on unmount/change.
 */
export function BotMediaImage({
  url,
  alt,
  className = "",
  loading = "lazy",
}: BotMediaImageProps) {
  const resolvedUrl = resolveMediaUrl(url);
  const bearerToken = getDashboardBearerToken();

  const [cookieErrorUrl, setCookieErrorUrl] = useState<string | null>(null);
  const [blobState, setBlobState] = useState<{
    forKey: string;
    objectUrl: string | null;
    failed: boolean;
  }>({ forKey: "", objectUrl: null, failed: false });

  const fetchKey = bearerToken ? `${resolvedUrl}::${bearerToken}` : "";

  useEffect(() => {
    if (!bearerToken || !fetchKey) return;
    const controller = new AbortController();
    let createdObjectUrl: string | null = null;
    let active = true;

    void fetch(resolvedUrl, {
      credentials: credentialsMode(),
      headers: authHeaders(),
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        createdObjectUrl = URL.createObjectURL(blob);
        if (!active) {
          URL.revokeObjectURL(createdObjectUrl);
          createdObjectUrl = null;
          return;
        }
        setBlobState({ forKey: fetchKey, objectUrl: createdObjectUrl, failed: false });
      })
      .catch(() => {
        if (!active || controller.signal.aborted) return;
        setBlobState({ forKey: fetchKey, objectUrl: null, failed: true });
      });

    return () => {
      active = false;
      controller.abort();
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
        createdObjectUrl = null;
      }
    };
  }, [bearerToken, fetchKey, resolvedUrl]);

  // Cookie mode: direct <img>
  if (!bearerToken) {
    if (cookieErrorUrl === resolvedUrl) {
      return (
        <span
          role="img"
          aria-label={alt || "图片加载失败"}
          className={`inline-flex min-h-[72px] min-w-[112px] flex-col items-center justify-center gap-1 rounded-[12px] bg-[#F5F5F7] px-3 py-2 text-[11px] text-[#86868B] ${className}`}
        >
          <ImageOff className="size-4 opacity-70" />
          <span>图片加载失败</span>
        </span>
      );
    }
    return (
      <img
        src={resolvedUrl}
        alt={alt}
        loading={loading}
        decoding="async"
        onError={() => setCookieErrorUrl(resolvedUrl)}
        className={className}
      />
    );
  }

  // Bearer token mode: authenticated Blob -> ObjectURL
  const isCurrent = blobState.forKey === fetchKey;
  if (isCurrent && blobState.failed) {
    return (
      <span
        role="img"
        aria-label={alt || "图片加载失败"}
        className={`inline-flex min-h-[72px] min-w-[112px] flex-col items-center justify-center gap-1 rounded-[12px] bg-[#F5F5F7] px-3 py-2 text-[11px] text-[#86868B] ${className}`}
      >
        <ImageOff className="size-4 opacity-70" />
        <span>图片加载失败</span>
      </span>
    );
  }

  if (!isCurrent || !blobState.objectUrl) {
    return (
      <span
        aria-label="图片加载中"
        className={`inline-block min-h-[96px] min-w-[120px] animate-pulse rounded-[12px] bg-[#F5F5F7] ${className}`}
      />
    );
  }

  return (
    <img
      src={blobState.objectUrl}
      alt={alt}
      loading={loading}
      decoding="async"
      className={className}
    />
  );
}
