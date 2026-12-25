/**
 * Hub-Bot — Global Real-Time SSE Event Stream (`GET /api/events`)
 *
 * Streams `HubGlobalEvent` frames (`connected`, `action_updated`, `todo_updated`,
 * `timer_updated`, `workspace_updated`) with optional `?workspaceId=<id>` filtering
 * (always passing through `scope === "personal"` events) and clean disconnect teardown.
 */

import { apiErrorFromUnknown, resolveRequestId } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import type { HubGlobalEvent } from "../bots/types.js";

const eventsLogger = createLogger({ module: "events" });
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;

export function matchesWorkspaceEventFilter(ev: HubGlobalEvent, filterWorkspaceId?: string): boolean {
  if (!filterWorkspaceId) return true;
  if (ev.type === "connected") return true;
  if ((ev.type === "todo_updated" || ev.type === "timer_updated") && ev.scope === "personal") {
    return true;
  }
  return ev.workspaceId === filterWorkspaceId;
}

export function handleEventRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
  opts?: { heartbeatIntervalMs?: number },
): Response | null {
  if (req.method !== "GET" || routePath !== "/events") {
    return null;
  }

  try {
    const url = new URL(req.url);
    const filterWorkspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
    const heartbeatMs = Math.max(50, opts?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
    const encoder = new TextEncoder();

    let cleanupRef: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let unsubscribe: (() => void) | null = null;
        let heartbeat: ReturnType<typeof setInterval> | null = null;

        const safeEnqueue = (chunk: string): boolean => {
          if (closed) return false;
          try {
            controller.enqueue(encoder.encode(chunk));
            return true;
          } catch {
            cleanup();
            return false;
          }
        };

        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = null;
          }
          req.signal.removeEventListener("abort", cleanup);
          try {
            controller.close();
          } catch {
            // already closed
          }
          eventsLogger.debug("SSE 全局事件流连接已关闭", {
            requestId,
            ...(filterWorkspaceId ? { workspaceId: filterWorkspaceId } : {}),
          });
        };

        cleanupRef = cleanup;

        if (req.signal.aborted) {
          cleanup();
          return;
        }

        req.signal.addEventListener("abort", cleanup);

        const connectedEvent: HubGlobalEvent = {
          type: "connected",
          ts: manager.now().toISOString(),
          ...(filterWorkspaceId ? { workspaceId: filterWorkspaceId } : {}),
        };
        safeEnqueue(`data: ${JSON.stringify(connectedEvent)}\n\n`);

        unsubscribe = manager.subscribeGlobalEvents((ev) => {
          if (!matchesWorkspaceEventFilter(ev, filterWorkspaceId)) return;
          safeEnqueue(`data: ${JSON.stringify(ev)}\n\n`);
        });

        heartbeat = setInterval(() => {
          safeEnqueue(": ping\n\n");
        }, heartbeatMs);
        heartbeat.unref?.();

        eventsLogger.info("SSE 全局事件流已建立", {
          requestId,
          ...(filterWorkspaceId ? { workspaceId: filterWorkspaceId } : {}),
        });
      },
      cancel() {
        cleanupRef?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Request-Id": requestId,
      },
    });
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
