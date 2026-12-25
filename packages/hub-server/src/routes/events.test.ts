import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ServerWebSocket } from "bun";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import type { WsBotSocketData } from "../bots/types.js";
import { clearMemoryLogsForTest, queryRecentLogs } from "../core/logger.js";
import {
  closeAllBotWebSockets,
  getActiveBotWebSocketCount,
  handleBotWsClose,
  handleBotWsOpen,
  MAX_BOT_WS_BUFFERED_BYTES,
} from "./bots.js";
import {
  closeAllEventStreams,
  getActiveEventStreamCount,
  handleEventRoutes,
} from "./events.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestManager(): { manager: BotRuntimeManager; store: BotStore; dir: string } {
  const dir = makeTempDir("hub-routes-backpressure-");
  const store = new BotStore(dir);
  const manager = new BotRuntimeManager({
    store,
    isHubLocked: () => false,
    timerOptions: { now: () => new Date("2026-12-25T10:00:00.000Z") },
    log: () => {},
    logError: () => {},
  });
  return { manager, store, dir };
}

interface MockBotWs {
  ws: ServerWebSocket<WsBotSocketData>;
  sent: Array<Record<string, unknown>>;
  closedWith: Array<{ code?: number; reason?: string }>;
  setBufferedAmount(bytes: number): void;
}

function createMockBotWs(botId: string, initialBuffered = 0): MockBotWs {
  let bufferedAmount = initialBuffered;
  const sent: Array<Record<string, unknown>> = [];
  const closedWith: Array<{ code?: number; reason?: string }> = [];

  const raw = {
    data: { botId } as WsBotSocketData,
    getBufferedAmount: () => bufferedAmount,
    send: (payload: string) => {
      sent.push(JSON.parse(payload) as Record<string, unknown>);
      return payload.length;
    },
    close: (code?: number, reason?: string) => {
      closedWith.push({ code, reason });
    },
  };

  return {
    ws: raw as unknown as ServerWebSocket<WsBotSocketData>,
    sent,
    closedWith,
    setBufferedAmount(bytes: number) {
      bufferedAmount = bytes;
    },
  };
}

afterEach(() => {
  closeAllEventStreams();
  closeAllBotWebSockets();
  clearMemoryLogsForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("SSE backpressure & graceful shutdown (routes/events.ts)", () => {
  it("disconnects slow SSE consumers when desiredSize <= 0, unsubscribes, and logs warn", async () => {
    const { manager, store } = createTestManager();
    const ws = store.resolveWorkspaceOrThrow();

    try {
      clearMemoryLogsForTest();
      const ac = new AbortController();
      const res = handleEventRoutes(
        new Request(`http://127.0.0.1/api/events?workspaceId=${ws.id}`, {
          method: "GET",
          signal: ac.signal,
        }),
        "/events",
        manager,
        "req_slow_sse",
        { highWaterMark: 2, heartbeatMs: 60_000 },
      );

      expect(res).not.toBeNull();
      expect(getActiveEventStreamCount()).toBe(1);
      expect(manager.getGlobalEventSubscriberCount()).toBe(1);

      // Do NOT consume the stream; emit multiple global events to saturate highWaterMark (2)
      // Chunk #1 was `connected`, chunk #2 fills desiredSize to 0, chunk #3 hits desiredSize <= 0 -> disconnect
      for (let i = 0; i < 4; i++) {
        manager.todos.createTodo({
          scope: "workspace",
          workspaceId: ws.id,
          title: `慢消费测试待办 ${i}`,
        });
      }

      expect(getActiveEventStreamCount()).toBe(0);
      expect(manager.getGlobalEventSubscriberCount()).toBe(0);

      // Verify structured warn log carries requestId, workspaceId, desiredSize
      const warnLogs = queryRecentLogs({
        level: "warn",
        module: "events",
        requestId: "req_slow_sse",
      });
      expect(warnLogs.length).toBeGreaterThanOrEqual(1);
      expect(warnLogs[0]).toMatchObject({
        requestId: "req_slow_sse",
        workspaceId: ws.id,
        desiredSize: 0,
      });

      // Draining the closed stream yields buffered frames then ends cleanly with done: true
      const reader = res!.body!.getReader();
      let chunks = 0;
      while (true) {
        const { done } = await reader.read();
        if (done) break;
        chunks += 1;
      }
      expect(chunks).toBe(2);
    } finally {
      await manager.stopAll();
    }
  });

  it("tracks active SSE streams and closes all of them via closeAllEventStreams()", async () => {
    const { manager, store } = createTestManager();
    const ws = store.resolveWorkspaceOrThrow();

    try {
      const res1 = handleEventRoutes(
        new Request(`http://127.0.0.1/api/events?workspaceId=${ws.id}`, { method: "GET" }),
        "/events",
        manager,
        "req_shutdown_1",
        { heartbeatMs: 60_000 },
      );
      const res2 = handleEventRoutes(
        new Request("http://127.0.0.1/api/events", { method: "GET" }),
        "/events",
        manager,
        "req_shutdown_2",
        { heartbeatMs: 60_000 },
      );
      const res3 = handleEventRoutes(
        new Request(`http://127.0.0.1/api/events?workspaceId=${ws.id}`, { method: "GET" }),
        "/events",
        manager,
        "req_shutdown_3",
        { heartbeatMs: 60_000 },
      );

      expect(getActiveEventStreamCount()).toBe(3);
      expect(manager.getGlobalEventSubscriberCount()).toBe(3);

      // Read initial connected frames so readers are ready to observe EOF right after closeAllEventStreams()
      const readers = [res1!.body!.getReader(), res2!.body!.getReader(), res3!.body!.getReader()];
      for (const reader of readers) {
        const first = await reader.read();
        expect(first.done).toBe(false);
      }

      const closedCount = closeAllEventStreams();
      expect(closedCount).toBe(3);
      expect(getActiveEventStreamCount()).toBe(0);
      expect(manager.getGlobalEventSubscriberCount()).toBe(0);

      // Second shutdown call is idempotent
      expect(closeAllEventStreams()).toBe(0);

      for (const reader of readers) {
        const next = await reader.read();
        expect(next.done).toBe(true);
      }
    } finally {
      await manager.stopAll();
    }
  });
});

describe("Bot WebSocket registry, shutdown & slow-consumer backpressure (routes/bots.ts)", () => {
  it("tracks active Bot WS connections and closes all via closeAllBotWebSockets() with 1001 server_shutdown", async () => {
    const { manager, store } = createTestManager();
    const wsRecord = store.resolveWorkspaceOrThrow();
    const bot = store.createBot({
      workspaceId: wsRecord.id,
      name: "WS 测试助手",
      framework: "custom",
    });

    try {
      const sock1 = createMockBotWs(bot.id);
      const sock2 = createMockBotWs(bot.id);
      const sock3 = createMockBotWs(bot.id);

      handleBotWsOpen(sock1.ws, manager);
      handleBotWsOpen(sock2.ws, manager);
      handleBotWsOpen(sock3.ws, manager);

      expect(getActiveBotWebSocketCount()).toBe(3);
      expect(sock1.sent[0]?.type).toBe("connected");
      expect(sock2.sent[0]?.type).toBe("connected");
      expect(sock3.sent[0]?.type).toBe("connected");

      // Normal close removes single socket
      handleBotWsClose(sock3.ws);
      expect(getActiveBotWebSocketCount()).toBe(2);

      // Graceful shutdown closes remaining sockets with (1001, "server_shutdown")
      const closed = closeAllBotWebSockets();
      expect(closed).toBe(2);
      expect(getActiveBotWebSocketCount()).toBe(0);
      expect(sock1.closedWith).toEqual([{ code: 1001, reason: "server_shutdown" }]);
      expect(sock2.closedWith).toEqual([{ code: 1001, reason: "server_shutdown" }]);
      expect(sock3.closedWith).toEqual([]);

      // Unsubscribe took effect: emitting a Bot event sends nothing to closed sockets
      const sentBefore1 = sock1.sent.length;
      const sentBefore2 = sock2.sent.length;
      const sentBefore3 = sock3.sent.length;
      manager.updateBotMemorySoul(bot.id, "updated soul after shutdown", "user");

      expect(sock1.sent.length).toBe(sentBefore1);
      expect(sock2.sent.length).toBe(sentBefore2);
      expect(sock3.sent.length).toBe(sentBefore3);

      // Idempotent second call
      expect(closeAllBotWebSockets()).toBe(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("evicts slow Bot WS client with (1008, slow_consumer) without calling send() when buffered > 2MB", async () => {
    const { manager, store } = createTestManager();
    const wsRecord = store.resolveWorkspaceOrThrow();
    const bot = store.createBot({
      workspaceId: wsRecord.id,
      name: "WS 背压测试助手",
      framework: "custom",
    });

    try {
      clearMemoryLogsForTest();
      expect(MAX_BOT_WS_BUFFERED_BYTES).toBe(2 * 1024 * 1024);

      const slowSock = createMockBotWs(bot.id, 0);
      handleBotWsOpen(slowSock.ws, manager);
      expect(getActiveBotWebSocketCount()).toBe(1);
      expect(slowSock.sent).toHaveLength(1); // initial connected frame

      // Simulate client falling behind: bufferedAmount exceeds 2MB limit
      slowSock.setBufferedAmount(MAX_BOT_WS_BUFFERED_BYTES + 1);
      const sendCountBefore = slowSock.sent.length;

      // Trigger a Bot stream event -> must NOT call send(), must close(1008, "slow_consumer") and drop count to 0
      manager.updateBotMemorySoul(bot.id, "trigger memory_updated event", "user");

      expect(slowSock.sent.length).toBe(sendCountBefore);
      expect(slowSock.closedWith).toEqual([{ code: 1008, reason: "slow_consumer" }]);
      expect(getActiveBotWebSocketCount()).toBe(0);

      // Verify structured warn log carries botId, bufferedBytes, limitBytes
      const warnLogs = queryRecentLogs({ level: "warn", module: "bots", botId: bot.id });
      expect(warnLogs.length).toBeGreaterThanOrEqual(1);
      expect(warnLogs[0]).toMatchObject({
        botId: bot.id,
        bufferedBytes: MAX_BOT_WS_BUFFERED_BYTES + 1,
        limitBytes: MAX_BOT_WS_BUFFERED_BYTES,
      });

      // Subsequent events must not invoke send() or close() again (subscription cleaned up)
      manager.updateBotMemorySoul(bot.id, "second update after eviction", "user");
      expect(slowSock.sent.length).toBe(sendCountBefore);
      expect(slowSock.closedWith).toHaveLength(1);
    } finally {
      await manager.stopAll();
    }
  });
});
