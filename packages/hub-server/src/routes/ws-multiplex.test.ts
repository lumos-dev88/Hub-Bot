import { afterEach, describe, expect, it } from "bun:test";
import type { ServerWebSocket } from "bun";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import type { HubGlobalEvent, WsBotSocketData } from "../bots/types.js";
import { clearMemoryLogsForTest, queryRecentLogs } from "../core/logger.js";
import { startHttpServer } from "../http-server.js";
import {
  MAX_BOT_WS_BUFFERED_BYTES,
  closeAllBotWebSockets,
  getActiveBotWebSocketCount,
  handleBotWsClose,
  handleBotWsMessage,
  handleBotWsOpen,
} from "./bots.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestManager(opts?: {
  onSendPrompt?: (botId: string, text: string) => Promise<void> | void;
}): { manager: BotRuntimeManager; store: BotStore; dir: string } {
  const dir = makeTempDir("hub-ws-mux-");
  const store = new BotStore(dir);
  const manager = new BotRuntimeManager({
    store,
    isHubLocked: () => false,
    streamCoalesceMs: 0,
    crashRecoveryDelayMs: -1,
    timerOptions: { now: () => new Date("2026-12-26T12:00:00.000Z") },
    log: () => {},
    logError: () => {},
    createAdapter: (bot) => ({
      framework: "custom",
      start: async () => {},
      stop: async () => {},
      interrupt: async () => {},
      health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
      sendPrompt: async (input) => {
        await opts?.onSendPrompt?.(bot.id, input.text);
        return { finalText: `reply:${bot.name}`, stopReason: "end_turn" };
      },
    }),
  });
  return { manager, store, dir };
}

interface MockBotSocketHarness {
  ws: ServerWebSocket<WsBotSocketData>;
  sent: Array<Record<string, unknown>>;
  closedWith: Array<{ code?: number; reason?: string }>;
  setBufferedAmount: (bytes: number) => void;
}

function createMockSocket(data: WsBotSocketData, initialBuffered = 0): MockBotSocketHarness {
  let bufferedAmount = initialBuffered;
  const sent: Array<Record<string, unknown>> = [];
  const closedWith: Array<{ code?: number; reason?: string }> = [];

  const raw = {
    data,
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
    setBufferedAmount: (bytes: number) => {
      bufferedAmount = bytes;
    },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 2_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

afterEach(() => {
  closeAllBotWebSockets();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("HUB-23 — Multiplexed WebSocket (/ws) protocol, workspace_event, zero-disconnect bot switching & SSE removal", () => {
  it("supports multiplex open, sub_workspace filtering with personal passthrough, unsub_workspace, and ping/pong", async () => {
    const { manager, store } = createTestManager();
    const wsA = store.resolveWorkspaceOrThrow();
    const wsB = store.createWorkspace({ name: "隔离项目 B" });

    try {
      const sock = createMockSocket({ botId: "" });
      handleBotWsOpen(sock.ws, manager);

      expect(getActiveBotWebSocketCount()).toBe(1);
      expect(sock.closedWith).toEqual([]);
      expect(sock.sent[0]).toMatchObject({ type: "ws_connected" });
      expect(typeof sock.sent[0]?.ts).toBe("string");
      expect(manager.getGlobalEventSubscriberCount()).toBe(0);

      // ping/pong works without subscribing any bot
      handleBotWsMessage(sock.ws, JSON.stringify({ type: "ping" }), manager);
      expect(sock.sent[sock.sent.length - 1]).toEqual({ type: "pong" });

      // sub_workspace wsA -> emits wrapped workspace_event(connected)
      handleBotWsMessage(sock.ws, JSON.stringify({ type: "sub_workspace", workspaceId: wsA.id }), manager);
      expect(manager.getGlobalEventSubscriberCount()).toBe(1);
      expect(sock.sent[sock.sent.length - 1]).toMatchObject({
        type: "workspace_event",
        event: { type: "connected", workspaceId: wsA.id },
      });

      // Emit wsB event (filtered), personal todo (passes through), wsA action (passes through)
      const beforeEvents = sock.sent.length;
      manager.actions.pushAction({
        workspaceId: wsB.id,
        category: "notice",
        fromBotId: "bot-b",
        fromBotName: "B",
        fromTier: "worker",
        subject: "B项目通知",
        body: "不应推送给 wsA",
      });
      const personalTodo = manager.todos.createTodo({ scope: "personal", title: "个人全局待办" });
      const wsAAction = manager.actions.pushAction({
        workspaceId: wsA.id,
        category: "decision",
        fromBotId: "bot-a",
        fromBotName: "A",
        fromTier: "leader",
        subject: "A项目决策",
        body: "应推送给 wsA",
      });

      const receivedEvents = sock.sent
        .slice(beforeEvents)
        .filter((f) => f.type === "workspace_event")
        .map((f) => f.event as HubGlobalEvent);

      expect(receivedEvents).toHaveLength(2);
      expect(receivedEvents[0]).toMatchObject({
        type: "todo_updated",
        scope: "personal",
        todoId: personalTodo.id,
      });
      expect(receivedEvents[1]).toMatchObject({
        type: "action_updated",
        workspaceId: wsA.id,
        actionId: wsAAction.id,
      });

      // Switch workspace via sub_workspace(wsB) -> unsubscribes wsA, subscribes wsB (still exactly 1 listener!)
      handleBotWsMessage(sock.ws, JSON.stringify({ type: "sub_workspace", workspaceId: wsB.id }), manager);
      expect(manager.getGlobalEventSubscriberCount()).toBe(1);
      expect(sock.sent[sock.sent.length - 1]).toMatchObject({
        type: "workspace_event",
        event: { type: "connected", workspaceId: wsB.id },
      });

      // unsub_workspace -> removes workspace listener cleanly while keeping socket open
      handleBotWsMessage(sock.ws, JSON.stringify({ type: "unsub_workspace" }), manager);
      expect(manager.getGlobalEventSubscriberCount()).toBe(0);
      expect(sock.ws.data.workspaceId).toBeUndefined();
      expect(sock.closedWith).toEqual([]);
    } finally {
      await manager.stopAll();
    }
  });

  it("switches bots A -> B on the same WS without disconnecting, drops A events after switch, handles unsub_bot, invalid sub_bot, and explicit botId command routing", async () => {
    const receivedPrompts: Array<{ botId: string; text: string }> = [];
    const { manager, store } = createTestManager({
      onSendPrompt: (botId, text) => {
        receivedPrompts.push({ botId, text });
      },
    });
    const wsRecord = store.resolveWorkspaceOrThrow();
    const botA = store.createBot({ workspaceId: wsRecord.id, name: "助手A", framework: "custom", enabled: true });
    const botB = store.createBot({ workspaceId: wsRecord.id, name: "助手B", framework: "custom", enabled: true });

    try {
      // Handshake with workspaceId pre-bound
      const sock = createMockSocket({ botId: "", workspaceId: wsRecord.id });
      handleBotWsOpen(sock.ws, manager);
      expect(sock.sent[0]).toMatchObject({ type: "ws_connected", workspaceId: wsRecord.id });
      expect(sock.sent[1]).toMatchObject({
        type: "workspace_event",
        event: { type: "connected", workspaceId: wsRecord.id },
      });

      // Bot command without subscribed bot or explicit botId -> VALIDATION_ERROR without closing socket
      handleBotWsMessage(sock.ws, JSON.stringify({ type: "send", text: "你好" }), manager);
      expect(sock.sent[sock.sent.length - 1]).toMatchObject({
        type: "error",
        botId: "",
        code: "VALIDATION_ERROR",
      });
      expect(sock.closedWith).toEqual([]);

      // Invalid sub_bot -> BOT_NOT_FOUND without closing socket
      handleBotWsMessage(sock.ws, JSON.stringify({ type: "sub_bot", botId: "bot-nonexistent" }), manager);
      expect(sock.sent[sock.sent.length - 1]).toMatchObject({
        type: "error",
        botId: "bot-nonexistent",
        code: "BOT_NOT_FOUND",
      });
      expect(sock.closedWith).toEqual([]);

      // Subscribe bot A
      handleBotWsMessage(sock.ws, JSON.stringify({ type: "sub_bot", botId: botA.id }), manager);
      expect(sock.sent[sock.sent.length - 1]).toMatchObject({ type: "connected", botId: botA.id });
      expect(sock.ws.data.botId).toBe(botA.id);

      // Verify bot A events flow
      const beforeAEvent = sock.sent.length;
      manager.updateBotMemorySoul(botA.id, "soul A v1", "user");
      expect(sock.sent.slice(beforeAEvent).some((f) => f.type === "memory_updated" && f.botId === botA.id)).toBe(true);

      // Zero-disconnect switch to bot B
      handleBotWsMessage(sock.ws, JSON.stringify({ type: "sub_bot", botId: botB.id }), manager);
      expect(sock.sent[sock.sent.length - 1]).toMatchObject({ type: "connected", botId: botB.id });
      expect(sock.ws.data.botId).toBe(botB.id);
      expect(sock.closedWith).toEqual([]);

      // Emit event on A (MUST NOT be delivered) and event on B (MUST be delivered)
      const afterSwitchIdx = sock.sent.length;
      manager.updateBotMemorySoul(botA.id, "soul A v2", "user");
      manager.updateBotMemorySoul(botB.id, "soul B v1", "user");
      const postSwitchFrames = sock.sent.slice(afterSwitchIdx);
      expect(postSwitchFrames.some((f) => f.botId === botA.id)).toBe(false);
      expect(postSwitchFrames.some((f) => f.type === "memory_updated" && f.botId === botB.id)).toBe(true);

      // Explicit botId in uplink `send` routes to botA even while subscribed to botB
      handleBotWsMessage(
        sock.ws,
        JSON.stringify({ type: "send", botId: botA.id, text: "显式发给 A" }),
        manager,
      );
      await waitFor(() => receivedPrompts.some((p) => p.botId === botA.id && p.text.includes("显式发给 A")));
      expect(receivedPrompts.some((p) => p.botId === botA.id && p.text.includes("显式发给 A"))).toBe(true);

      // unsub_bot(botB) stops bot events while keeping workspace subscription alive
      handleBotWsMessage(sock.ws, JSON.stringify({ type: "unsub_bot", botId: botB.id }), manager);
      expect(sock.ws.data.botId).toBe("");
      expect(manager.getGlobalEventSubscriberCount()).toBe(1);

      const beforeUnsubCheck = sock.sent.length;
      manager.updateBotMemorySoul(botB.id, "soul B v2", "user");
      expect(sock.sent.slice(beforeUnsubCheck)).toEqual([]);

      // Workspace event still delivered after unsub_bot!
      manager.actions.pushAction({
        workspaceId: wsRecord.id,
        category: "notice",
        fromBotId: botB.id,
        fromBotName: botB.name,
        fromTier: botB.tier,
        subject: "退订 Bot 后仍收工作区事件",
        body: "ok",
      });
      expect(sock.sent.slice(beforeUnsubCheck).some((f) => f.type === "workspace_event")).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });

  it("cleans up BOTH bot and workspace listeners on close, closeAllBotWebSockets(), and slow-consumer backpressure", async () => {
    const { manager, store } = createTestManager();
    const wsRecord = store.resolveWorkspaceOrThrow();
    const bot = store.createBot({ workspaceId: wsRecord.id, name: "背压测试Bot", framework: "custom" });

    try {
      clearMemoryLogsForTest();
      expect(MAX_BOT_WS_BUFFERED_BYTES).toBe(2 * 1024 * 1024);

      // 1. Slow consumer with BOTH bot + workspace subscriptions active
      const slowSock = createMockSocket({ botId: "", workspaceId: wsRecord.id }, 0);
      handleBotWsOpen(slowSock.ws, manager);
      handleBotWsMessage(slowSock.ws, JSON.stringify({ type: "sub_bot", botId: bot.id }), manager);
      expect(getActiveBotWebSocketCount()).toBe(1);
      expect(manager.getGlobalEventSubscriberCount()).toBe(1);

      slowSock.setBufferedAmount(MAX_BOT_WS_BUFFERED_BYTES + 1);
      const sentBeforeEvict = slowSock.sent.length;
      manager.updateBotMemorySoul(bot.id, "trigger backpressure eviction", "user");

      expect(slowSock.sent.length).toBe(sentBeforeEvict);
      expect(slowSock.closedWith).toEqual([{ code: 1008, reason: "slow_consumer" }]);
      expect(getActiveBotWebSocketCount()).toBe(0);
      expect(manager.getGlobalEventSubscriberCount()).toBe(0);

      const warnLogs = queryRecentLogs({ level: "warn", module: "bots", botId: bot.id });
      expect(warnLogs.length).toBeGreaterThanOrEqual(1);
      expect(warnLogs[0]).toMatchObject({
        botId: bot.id,
        bufferedBytes: MAX_BOT_WS_BUFFERED_BYTES + 1,
        limitBytes: MAX_BOT_WS_BUFFERED_BYTES,
      });

      // 2. Active registry + graceful shutdown cleans up BOTH listeners on all sockets
      const sock1 = createMockSocket({ botId: bot.id }); // legacy compat mode
      const sock2 = createMockSocket({ botId: "", workspaceId: wsRecord.id }); // multiplex mode
      const sock3 = createMockSocket({ botId: "", workspaceId: wsRecord.id });

      handleBotWsOpen(sock1.ws, manager);
      handleBotWsOpen(sock2.ws, manager);
      handleBotWsMessage(sock2.ws, JSON.stringify({ type: "sub_bot", botId: bot.id }), manager);
      handleBotWsOpen(sock3.ws, manager);

      expect(sock1.sent[0]?.type).toBe("connected");
      expect(getActiveBotWebSocketCount()).toBe(3);
      expect(manager.getGlobalEventSubscriberCount()).toBe(2);

      // Closing sock3 drops both registry count and global subscriber count
      handleBotWsClose(sock3.ws);
      expect(getActiveBotWebSocketCount()).toBe(2);
      expect(manager.getGlobalEventSubscriberCount()).toBe(1);

      // closeAllBotWebSockets closes remaining sockets with (1001, "server_shutdown") & zero leaked listeners
      const closedCount = closeAllBotWebSockets();
      expect(closedCount).toBe(2);
      expect(getActiveBotWebSocketCount()).toBe(0);
      expect(manager.getGlobalEventSubscriberCount()).toBe(0);
      expect(sock1.closedWith).toEqual([{ code: 1001, reason: "server_shutdown" }]);
      expect(sock2.closedWith).toEqual([{ code: 1001, reason: "server_shutdown" }]);
      expect(closeAllBotWebSockets()).toBe(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("upgrades real HTTP /ws (multiplex & legacy ?bot= compat), rejects invalid ?bot= with 404, enforces 401 auth, and returns 404 ROUTE_NOT_FOUND for retired GET /api/events", async () => {
    const { manager, store, dir } = createTestManager();
    const wsRecord = store.resolveWorkspaceOrThrow();
    const botA = store.createBot({ workspaceId: wsRecord.id, name: "真实WS助手A", framework: "custom", enabled: true });
    const botB = store.createBot({ workspaceId: wsRecord.id, name: "真实WS助手B", framework: "custom", enabled: true });

    const savedHubDir = process.env.HUB_BOT_DIR;
    const savedApiToken = process.env.HUB_API_TOKEN;
    const token = "hub23-test-token-xyz";
    process.env.HUB_BOT_DIR = dir;
    process.env.HUB_API_TOKEN = token;

    const srv = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    const httpBase = `http://127.0.0.1:${srv.port}`;
    const wsBase = `ws://127.0.0.1:${srv.port}`;

    let muxWs: WebSocket | null = null;
    let legacyWs: WebSocket | null = null;

    try {
      // 1. Retired GET /api/events MUST return 404 ROUTE_NOT_FOUND
      const retiredSseRes = await fetch(`${httpBase}/api/events`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(retiredSseRes.status).toBe(404);
      const retiredJson = (await retiredSseRes.json()) as { ok: boolean; error: { code: string } };
      expect(retiredJson.ok).toBe(false);
      expect(retiredJson.error.code).toBe("ROUTE_NOT_FOUND");

      // 2. Unauthenticated /ws -> 401 UNAUTHORIZED
      const unauthWsRes = await fetch(`${httpBase}/ws`);
      expect(unauthWsRes.status).toBe(401);

      // 3. Invalid ?bot= on /ws -> 404 BOT_NOT_FOUND
      const missingBotRes = await fetch(`${httpBase}/ws?bot=bot-missing&token=${token}`);
      expect(missingBotRes.status).toBe(404);
      const missingBotJson = (await missingBotRes.json()) as { ok: boolean; error: { code: string } };
      expect(missingBotJson.error.code).toBe("BOT_NOT_FOUND");

      // 4. Real multiplex WebSocket `/ws?token=...` (no ?bot=)
      const muxFrames: Array<Record<string, unknown>> = [];
      muxWs = new WebSocket(`${wsBase}/ws?token=${token}`);
      muxWs.onmessage = (ev) => {
        muxFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      };

      await waitFor(() => muxFrames.some((f) => f.type === "ws_connected"));
      expect(muxFrames[0]).toMatchObject({ type: "ws_connected" });

      muxWs.send(JSON.stringify({ type: "sub_workspace", workspaceId: wsRecord.id }));
      muxWs.send(JSON.stringify({ type: "sub_bot", botId: botA.id }));
      await waitFor(
        () =>
          muxFrames.some((f) => f.type === "workspace_event") &&
          muxFrames.some((f) => f.type === "connected" && f.botId === botA.id),
      );

      // Switch to botB over the same live socket
      muxWs.send(JSON.stringify({ type: "sub_bot", botId: botB.id }));
      await waitFor(() => muxFrames.some((f) => f.type === "connected" && f.botId === botB.id));

      // Trigger workspace action event -> wrapped in workspace_event
      const action = manager.actions.pushAction({
        workspaceId: wsRecord.id,
        category: "notice",
        fromBotId: botB.id,
        fromBotName: botB.name,
        fromTier: botB.tier,
        subject: "多路复用 WS 实时事件",
        body: "ok",
      });
      await waitFor(() =>
        muxFrames.some(
          (f) =>
            f.type === "workspace_event" &&
            (f.event as { type?: string; actionId?: string })?.actionId === action.id,
        ),
      );

      // 5. Legacy single-bot WebSocket `/ws?bot=<id>&token=...` backward compatibility
      const legacyFrames: Array<Record<string, unknown>> = [];
      legacyWs = new WebSocket(`${wsBase}/ws?bot=${encodeURIComponent(botA.id)}&token=${token}`);
      legacyWs.onmessage = (ev) => {
        legacyFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      };
      await waitFor(() => legacyFrames.length >= 1);
      expect(legacyFrames[0]).toMatchObject({ type: "connected", botId: botA.id });

      muxWs.close();
      legacyWs.close();
      await waitFor(() => manager.getGlobalEventSubscriberCount() === 0 && getActiveBotWebSocketCount() === 0);
      expect(manager.getGlobalEventSubscriberCount()).toBe(0);
      expect(getActiveBotWebSocketCount()).toBe(0);
    } finally {
      try {
        muxWs?.close();
      } catch {}
      try {
        legacyWs?.close();
      } catch {}
      srv.stop(true);
      await manager.stopAll();
      if (savedHubDir === undefined) delete process.env.HUB_BOT_DIR;
      else process.env.HUB_BOT_DIR = savedHubDir;
      if (savedApiToken === undefined) delete process.env.HUB_API_TOKEN;
      else process.env.HUB_API_TOKEN = savedApiToken;
    }
  });
});
