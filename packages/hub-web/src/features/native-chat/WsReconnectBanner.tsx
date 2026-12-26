/**
 * HUB-33 — Unified Lightweight WebSocket Reconnect / Hub Restart Status Strip.
 *
 * Strictly follows `hub-bot-desktop-ui` Apple Light-First guidelines:
 *   - Zero visual footprint (`null`) in normal healthy state (no green dots)
 *   - Debounced (400ms) so initial cold connect and sub-second blips never flicker
 *   - Non-blocking warm amber strip (`#FFF8EB` / `#B64400`) with manual retry pill
 *   - Brief Apple Blue recovery acknowledgement (`#EEF5FE` / `#0066CC`) then auto-collapses
 */

import { useEffect, useRef, useState } from "react";
import { Check, RefreshCw, WifiOff } from "lucide-react";
import type { HubWsConnectionState } from "@/lib/hub-ws";
import {
  WS_BANNER_DEBOUNCE_MS,
  WS_BANNER_RECOVERED_MS,
  createWsBannerScheduler,
  type WsBannerScheduler,
  type WsBannerVisualState,
} from "@/lib/ws-banner";

export interface WsReconnectBannerProps {
  connectionState: HubWsConnectionState;
  onRetry: () => void;
  debounceMs?: number;
  recoveredMs?: number;
}

export function WsReconnectBanner({
  connectionState,
  onRetry,
  debounceMs = WS_BANNER_DEBOUNCE_MS,
  recoveredMs = WS_BANNER_RECOVERED_MS,
}: WsReconnectBannerProps) {
  const [visualState, setVisualState] = useState<WsBannerVisualState>("hidden");
  const schedulerRef = useRef<WsBannerScheduler | null>(null);

  useEffect(() => {
    const scheduler = createWsBannerScheduler(
      (next) => setVisualState(next),
      { debounceMs, recoveredMs },
    );
    schedulerRef.current = scheduler;
    return () => {
      scheduler.dispose();
      schedulerRef.current = null;
    };
  }, [debounceMs, recoveredMs]);

  useEffect(() => {
    schedulerRef.current?.update(connectionState);
  }, [connectionState]);

  if (visualState === "hidden") {
    return null;
  }

  if (visualState === "recovered") {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex shrink-0 items-center justify-center gap-1.5 border-b border-[#D6E6FB] bg-[#EEF5FE] px-5 py-1.5 text-xs font-medium tracking-normal text-[#0066CC] transition-all duration-200"
      >
        <Check className="size-3.5 shrink-0" />
        <span>已重新连接中心服务</span>
      </div>
    );
  }

  const isReconnecting = visualState === "reconnecting";

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-[#F2DFC2] bg-[#FFF8EB] px-5 py-1.5 text-xs tracking-normal text-[#B64400] transition-all duration-200"
    >
      <div className="flex min-w-0 items-center gap-2">
        {isReconnecting ? (
          <RefreshCw className="size-3.5 shrink-0 animate-spin" />
        ) : (
          <WifiOff className="size-3.5 shrink-0" />
        )}
        <span className="truncate font-medium">
          {isReconnecting
            ? "连接已断开，正在重连中心服务…"
            : "实时连接已中断，部分动态可能未同步"}
        </span>
      </div>
      <button
        type="button"
        onClick={onRetry}
        className="shrink-0 rounded-full border border-[#E6CDA6] bg-white px-2.5 py-0.5 text-[11px] font-medium tracking-normal text-[#B64400] transition-colors hover:bg-[#FFF2D9] active:scale-[0.98]"
      >
        立即重试
      </button>
    </div>
  );
}
