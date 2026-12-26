/**
 * HUB-33 — Debounced state controller for the global WebSocket reconnect banner.
 *
 * Guarantees:
 *   - Initial cold connect (`idle` / `connecting`) never flashes the banner.
 *   - Transient disconnects shorter than `debounceMs` (default 400ms) never flash.
 *   - Once visibly shown (`reconnecting` / `disconnected`), restoring `connected`
 *     briefly shows `recovered` (default 1500ms) before smoothly collapsing back
 *     to `hidden` (zero visual footprint in healthy state).
 */

import type { HubWsConnectionState } from "./hub-ws";

export const WS_BANNER_DEBOUNCE_MS = 400;
export const WS_BANNER_RECOVERED_MS = 1_500;

export type WsBannerVisualState =
  | "hidden"
  | "reconnecting"
  | "disconnected"
  | "recovered";

export interface WsBannerSchedulerOptions {
  debounceMs?: number;
  recoveredMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface WsBannerScheduler {
  update: (connState: HubWsConnectionState) => void;
  getVisualState: () => WsBannerVisualState;
  dispose: () => void;
}

export function createWsBannerScheduler(
  onChange: (next: WsBannerVisualState) => void,
  opts?: WsBannerSchedulerOptions,
): WsBannerScheduler {
  const debounceMs = opts?.debounceMs ?? WS_BANNER_DEBOUNCE_MS;
  const recoveredMs = opts?.recoveredMs ?? WS_BANNER_RECOVERED_MS;
  const setTimer =
    opts?.setTimer ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearTimer =
    opts?.clearTimer ??
    ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id));

  let visualState: WsBannerVisualState = "hidden";
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveredTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const setVisual = (next: WsBannerVisualState) => {
    if (disposed || visualState === next) return;
    visualState = next;
    onChange(next);
  };

  const clearDebounce = () => {
    if (debounceTimer !== null) {
      clearTimer(debounceTimer);
      debounceTimer = null;
    }
  };

  const clearRecovered = () => {
    if (recoveredTimer !== null) {
      clearTimer(recoveredTimer);
      recoveredTimer = null;
    }
  };

  return {
    update(connState: HubWsConnectionState) {
      if (disposed) return;
      clearDebounce();

      if (connState === "reconnecting" || connState === "closed") {
        clearRecovered();
        const target: WsBannerVisualState =
          connState === "reconnecting" ? "reconnecting" : "disconnected";
        if (visualState === "reconnecting" || visualState === "disconnected") {
          setVisual(target);
        } else {
          debounceTimer = setTimer(() => {
            debounceTimer = null;
            setVisual(target);
          }, debounceMs);
        }
        return;
      }

      if (connState === "connected") {
        if (visualState === "reconnecting" || visualState === "disconnected") {
          setVisual("recovered");
          clearRecovered();
          recoveredTimer = setTimer(() => {
            recoveredTimer = null;
            setVisual("hidden");
          }, recoveredMs);
        }
        return;
      }

      // "idle" or "connecting": never surface disconnect banner
      clearRecovered();
      if (visualState !== "hidden") {
        setVisual("hidden");
      }
    },

    getVisualState() {
      return visualState;
    },

    dispose() {
      disposed = true;
      clearDebounce();
      clearRecovered();
    },
  };
}
