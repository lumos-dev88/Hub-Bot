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
const DEFAULT_SSE_HIGH_WATER_MARK = 64;

export interface EventRouteOptions {
  highWaterMark?: number;
  heartbeatMs?: number;
  heartbeatIntervalMs?: number;
}

const activeEventStreams = new Set<() => void>();

export function getActiveEventStreamCount(): number {
  return activeEventStreams.size;
}

export function closeAllEventStreams(): number {
  const snapshot = Array.from(activeEventStreams);
  for (const cleanup of snapshot) {
    try {
      cleanup();
    } catch {
      // ignore cleanup error during shutdown
    }
  }
  activeEventStreams.clear();
  return snapshot.length;
}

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
  opts?: EventRouteOptions,
): Response | null {
  if (req.method !== "GET" || routePath !== "/events") {
    return null;
  }

  try {
    const url = new URL(req.url);
    const filterWorkspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
    const heartbeatMs = Math.max(50, opts?.heartbeatMs ?? opts?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
    const highWaterMark =
      typeof opts?.highWaterMark === "number" && Number.isFinite(opts.highWaterMark) && opts.highWaterMark >= 0
        ? opts.highWaterMark
        : DEFAULT_SSE_HIGH_WATER_MARK;
    const encoder = new TextEncoder();

    let cleanupRef: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          let closed = false;
          let unsubscribe: (() => void) | null = null;
          let heartbeat: ReturnType<typeof setInterval> | null = null;

          const cleanup = () => {
            if (closed) return;
            closed = true;
            activeEventStreams.delete(cleanup);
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

          const safeEnqueue = (chunk: string): boolean => {
            if (closed) return false;
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              eventsLogger.warn("SSE 慢消费者触发背压断流，已主动关闭连接", {
                requestId,
                workspaceId: filterWorkspaceId ?? null,
                desiredSize: controller.desiredSize,
              });
              cleanup();
              return false;
            }
            try {
              controller.enqueue(encoder.encode(chunk));
              return true;
            } catch {
              cleanup();
              return false;
            }
          };

          cleanupRef = cleanup;

          if (req.signal.aborted) {
            cleanup();
            return;
          }

          activeEventStreams.add(cleanup);
          req.signal.addEventListener("abort", cleanup);

          const connectedEvent: HubGlobalEvent = {
            type: "connected",
            ts: manager.now().toISOString(),
            ...(filterWorkspaceId ? { workspaceId: filterWorkspaceId } : {}),
          };
          if (!safeEnqueue(`data: ${JSON.stringify(connectedEvent)}\n\n`)) {
            return;
          }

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
      },
      new CountQueuingStrategy({ highWaterMark }),
    );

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
