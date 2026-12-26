import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  connectGlobalEvents,
  type HubGlobalEvent,
} from "@/features/desktop/api";
import {
  computeBackoffWithJitter,
  emitAuthState,
  resetAuthEventState,
} from "@/lib/auth-api";
import { resetHubWsForTests } from "@/lib/hub-ws";
import { connectBotWs, type ServerBotView } from "./api";
import { buildOrgSidebarTree } from "./catalog";
import { markLiveWrite } from "./threadLedger";
import {
  deriveBotsFromViews,
  deriveChannelsByBot,
  resolveSelectedBotId,
  resolveSelectedWorkspaceId,
  useBotsStore,
} from "./useBotsStore";

function makeServerView(id: string, enabled = true): ServerBotView {
  return {
    bot: {
      id,
      name: `Bot ${id}`,
      description: "test bot",
      framework: "antigravity",
      frameworkConfig: { workingDir: "~/代码", skipPermissions: false },
      enabled,
      avatarSeed: 162,
      avatarShape: "orbit",
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    runtime: {
      status: enabled ? "running" : "stopped",
      activeTurns: 0,
      currentModelId: "gemini-4-neon-high",
    },
    projects: [
      {
        id: "proj-1",
        name: "hub-bot",
        workingDir: "~/代码/devtailor-hub",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T00:00:00.000Z",
      },
    ],
    activeProjectId: "proj-1",
    channels: [
      {
        type: "wechat",
        configured: true,
        connected: true,
        status: "online",
        summary: "wxid_123",
      },
      {
        type: "dingtalk",
        configured: true,
        connected: false,
        status: "offline",
        summary: "ding_app",
        allowlist: ["staff_1"],
      },
      {
        type: "feishu",
        configured: false,
        connected: false,
        status: "unconfigured",
        summary: "未绑定",
      },
      {
        type: "devtailor",
        configured: true,
        connected: true,
        status: "online",
        summary: "1 台设备",
      },
    ],
  };
}

describe("useBotsStore", () => {
  beforeEach(() => {
    useBotsStore.getState().reset();
  });

  test("resolves effective selected bot id and derives BotConfig views including runtime error state", () => {
    const errView = makeServerView("b3", true);
    errView.runtime.status = "error";
    errView.runtime.lastError = '未找到可执行命令 "__missing_cli__"';

    const views = [makeServerView("b1", true), makeServerView("b2", false), errView];
    expect(resolveSelectedBotId(null, views)).toBe("b1");
    expect(resolveSelectedBotId("missing", views)).toBe("b1");
    expect(resolveSelectedBotId("b2", views)).toBe("b2");

    const bots = deriveBotsFromViews(views, {});
    expect(bots).toHaveLength(3);
    expect(bots[0].status).toBe("running");
    expect(bots[0].channels).toEqual(["wechat", "dingtalk", "devtailor"]);
    expect(bots[1].status).toBe("paused");
    expect(bots[2].status).toBe("error");
    expect(bots[2].lastError).toContain("__missing_cli__");

    const channelsMap = deriveChannelsByBot(views);
    expect(channelsMap.b1.map((c) => c.type)).toEqual([
      "wechat",
      "dingtalk",
      "feishu",
      "devtailor",
    ]);
  });

  test("reduces websocket turn lifecycle and project switch events in store", () => {
    const store = useBotsStore.getState();
    store.setServerViews([makeServerView("b1")]);
    store.selectBot("b1");

    store.applyWsEvent("b1", {
      type: "turn_start",
      botId: "b1",
      channel: "dingtalk",
      statusLabel: "思考中…",
      userMessage: {
        id: "m-user-1",
        ts: "2026-12-24T03:00:00.000Z",
        role: "user",
        channel: "dingtalk",
        sender: "staff_1",
        text: "你好",
      },
    });

    let state = useBotsStore.getState();
    expect(state.messagesByBot.b1).toHaveLength(1);
    expect(state.messagesByBot.b1[0].text).toBe("你好");
    expect(state.streamStateByBot.b1.isStreaming).toBe(true);
    expect(state.streamStateByBot.b1.statusLabel).toBe("思考中…");
    expect(typeof state.streamStateByBot.b1.startedAt).toBe("number");
    const startedAt = state.streamStateByBot.b1.startedAt;

    store.applyWsEvent("b1", {
      type: "turn_status",
      botId: "b1",
      statusLabel: "等待目录写锁（当前由「测试负责人」占用）…",
    });
    expect(useBotsStore.getState().streamStateByBot.b1.statusLabel).toBe(
      "等待目录写锁（当前由「测试负责人」占用）…",
    );

    store.applyWsEvent("b1", {
      type: "turn_status",
      botId: "b1",
    });
    expect(useBotsStore.getState().streamStateByBot.b1.statusLabel).toBeUndefined();

    store.applyWsEvent("b1", { type: "reasoning_delta", botId: "b1", text: "先检查目录" });
    store.applyWsEvent("b1", { type: "tool_start", botId: "b1", toolId: "t1", name: "ls" });
    store.applyWsEvent("b1", {
      type: "tool_update",
      botId: "b1",
      toolId: "t1",
      name: "ls",
      summary: "packages/hub-web",
    });
    store.applyWsEvent("b1", {
      type: "tool_end",
      botId: "b1",
      toolId: "t1",
      name: "ls",
      ok: true,
      durationMs: 12,
    });
    store.applyWsEvent("b1", { type: "delta", botId: "b1", text: "目录正常" });

    state = useBotsStore.getState();
    expect(state.streamStateByBot.b1.startedAt).toBe(startedAt);
    expect(state.streamStateByBot.b1.reasoning).toBe("先检查目录");
    expect(state.streamStateByBot.b1.text).toBe("目录正常");
    expect(state.streamStateByBot.b1.blocks.map((b) => b.type)).toEqual([
      "reasoning",
      "tool",
      "text",
    ]);
    expect(state.streamStateByBot.b1.tools).toEqual([
      {
        toolId: "t1",
        name: "ls",
        status: "done",
        summary: "packages/hub-web",
        durationMs: 12,
      },
    ]);

    store.applyWsEvent("b1", { type: "turn_stopping", botId: "b1" });
    expect(useBotsStore.getState().streamStateByBot.b1.stopping).toBe(true);

    store.applyWsEvent("b1", {
      type: "queue_updated",
      botId: "b1",
      pausedReason: "interrupted",
      items: [
        {
          id: "q-1",
          text: "后续追问",
          channel: "dashboard",
          sender: "dashboard-user",
          deliveryMode: "queue",
          queuedAt: "2026-12-24T03:00:01.000Z",
        },
      ],
    });
    expect(useBotsStore.getState().queueByBot.b1.items).toHaveLength(1);
    expect(useBotsStore.getState().queueByBot.b1.pausedReason).toBe("interrupted");
    expect(useBotsStore.getState().serverViews[0].runtime.queuedCount).toBe(1);

    store.applyWsEvent("b1", {
      type: "turn_end",
      botId: "b1",
      botMessage: {
        id: "m-bot-1",
        ts: "2026-12-24T03:00:02.000Z",
        role: "bot",
        channel: "dingtalk",
        sender: "b1",
        text: "目录正常",
      },
    });

    state = useBotsStore.getState();
    expect(state.streamStateByBot.b1.isStreaming).toBe(false);
    expect(state.messagesByBot.b1.map((m) => m.id)).toEqual(["m-user-1", "m-bot-1"]);

    store.applyWsEvent("b1", {
      type: "project_switched",
      botId: "b1",
      activeProjectId: "proj-2",
      selectedProjectIds: ["proj-2", "proj-1"],
      projects: [
        {
          id: "proj-1",
          name: "hub-bot",
          workingDir: "~/代码/devtailor-hub",
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
        {
          id: "proj-2",
          name: "next-proj",
          workingDir: "~/代码/next-proj",
          createdAt: "2026-12-24T03:01:00.000Z",
          updatedAt: "2026-12-24T03:01:00.000Z",
        },
      ],
    });

    state = useBotsStore.getState();
    expect(state.serverViews[0].activeProjectId).toBe("proj-2");
    expect(state.serverViews[0].selectedProjectIds).toEqual(["proj-2", "proj-1"]);
    // Messages remain unified and untouched when workspace folder scope changes!
    expect(state.messagesByBot.b1.map((m) => m.id)).toEqual(["m-user-1", "m-bot-1"]);

    store.applyWsEvent("b1", {
      type: "mailbox_updated",
      botId: "b1",
      unreadMailCount: 3,
    });
    state = useBotsStore.getState();
    expect(state.serverViews[0].runtime.unreadMailCount).toBe(3);
  });

  test("buildOrgSidebarTree nests L3 workers under L2 leads and keeps unassigned workers visible", () => {
    const vLeader = makeServerView("leader-1");
    vLeader.bot.tier = "leader";
    vLeader.bot.name = "总架构领导人";

    const vLeadFe = makeServerView("lead-fe");
    vLeadFe.bot.tier = "lead";
    vLeadFe.bot.reportsTo = "leader-1";
    vLeadFe.bot.name = "前端负责人";

    const vLeadBe = makeServerView("lead-be");
    vLeadBe.bot.tier = "lead";
    vLeadBe.bot.reportsTo = "leader-1";
    vLeadBe.bot.name = "后端负责人";

    const vWorkerFe = makeServerView("worker-fe");
    vWorkerFe.bot.tier = "worker";
    vWorkerFe.bot.reportsTo = "lead-fe";
    vWorkerFe.bot.name = "前端开发 Agent";

    const vWorkerUnassigned = makeServerView("worker-free");
    vWorkerUnassigned.bot.tier = "worker";
    vWorkerUnassigned.bot.reportsTo = "leader-1"; // reports directly to L1, not an L2 lead
    vWorkerUnassigned.bot.name = "机动QA Agent";

    const bots = deriveBotsFromViews(
      [vLeader, vLeadFe, vLeadBe, vWorkerFe, vWorkerUnassigned],
      {},
    );
    const tree = buildOrgSidebarTree(bots);

    expect(tree.leaders.map((b) => b.id)).toEqual(["leader-1"]);
    expect(tree.departments).toHaveLength(2);
    expect(tree.departments[0].lead.id).toBe("lead-fe");
    expect(tree.departments[0].members.map((m) => m.id)).toEqual(["worker-fe"]);
    expect(tree.departments[1].lead.id).toBe("lead-be");
    expect(tree.departments[1].members).toEqual([]);
    expect(tree.unassignedWorkers.map((w) => w.id)).toEqual(["worker-free"]);

    // When unassigned worker moves under lead-be, it moves out of unassignedWorkers into lead-be's members
    const movedBots = bots.map((b) =>
      b.id === "worker-free" ? { ...b, reportsTo: "lead-be" } : b,
    );
    const movedTree = buildOrgSidebarTree(movedBots);
    expect(movedTree.unassignedWorkers).toEqual([]);
    expect(movedTree.departments[1].members.map((m) => m.id)).toEqual(["worker-free"]);
  });

  test("scopes resolveSelectedWorkspaceId and resolveSelectedBotId strictly to active project single-switch", () => {
    const vOps = makeServerView("bot-ops-1");
    vOps.bot.workspaceId = "ws-default";
    const vHub = makeServerView("bot-hub-1");
    vHub.bot.workspaceId = "ws-hub";

    const workspaces = [
      {
        workspace: {
          id: "ws-default",
          name: "ops-server",
          description: "",
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
        botCount: 1,
        runningBotCount: 1,
        unreadMailCount: 0,
      },
      {
        workspace: {
          id: "ws-hub",
          name: "hub-bot",
          description: "",
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
        botCount: 1,
        runningBotCount: 1,
        unreadMailCount: 2,
      },
      {
        workspace: {
          id: "ws-empty",
          name: "new-project",
          description: "",
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
        botCount: 0,
        runningBotCount: 0,
        unreadMailCount: 0,
      },
    ];

    expect(resolveSelectedWorkspaceId(null, workspaces)).toBe("ws-default");
    expect(resolveSelectedWorkspaceId("ws-missing", workspaces)).toBe("ws-default");
    expect(resolveSelectedWorkspaceId("ws-hub", workspaces)).toBe("ws-hub");

    // Single-switch into ws-hub only selects bots inside ws-hub
    expect(resolveSelectedBotId("bot-ops-1", [vOps, vHub], "ws-hub")).toBe("bot-hub-1");
    // Single-switch into an empty project returns null (never leaks a bot from another project!)
    expect(resolveSelectedBotId("bot-ops-1", [vOps, vHub], "ws-empty")).toBeNull();
  });
});

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  sent: string[] = [];
  closeCalls = 0;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(payload: object): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  triggerClose(code = 1006): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.closeCalls += 1;
    if (this.readyState !== MockWebSocket.CLOSED) {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.({ code });
    }
  }
}

describe("HUB-15 / HUB-23 — multiplexed hubWs resilience, zero-disconnect switch, refetch reconciliation & 401 self-heal", () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    MockWebSocket.instances = [];
    resetHubWsForTests();
    resetAuthEventState();
    useBotsStore.getState().reset();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    useBotsStore.getState().reset();
    resetHubWsForTests();
    resetAuthEventState();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
  });

  test("computeBackoffWithJitter applies ±25% jitter around exponential backoff", () => {
    expect(computeBackoffWithJitter(1000, 15_000, 1, () => 0)).toBe(750);
    expect(computeBackoffWithJitter(1000, 15_000, 1, () => 0.5)).toBe(1000);
    expect(computeBackoffWithJitter(1000, 15_000, 1, () => 1)).toBe(1250);
    expect(computeBackoffWithJitter(1000, 15_000, 3, () => 0)).toBe(3000);
    expect(computeBackoffWithJitter(1000, 15_000, 10, () => 1)).toBe(18_750);
  });

  test("connectBotWs detects seq gaps, triggers onReconnect on 1008 slow_consumer recovery, and halts on terminal 4001/4401", async () => {
    const seqGaps: Array<[number, number]> = [];
    let reconnectCount = 0;
    let authErrors = 0;
    const states: string[] = [];

    const handle = connectBotWs("bot-1", {
      baseRetryMs: 15,
      maxRetryMs: 30,
      random: () => 0.5,
      onEvent: () => {},
      onConnectionChange: (s) => states.push(s),
      onReconnect: () => {
        reconnectCount += 1;
      },
      onSeqGap: (expected, received) => {
        seqGaps.push([expected, received]);
      },
      onAuthError: () => {
        authErrors += 1;
      },
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0]!;
    ws1.open();
    // Initial connect must NOT fire onReconnect
    expect(reconnectCount).toBe(0);

    // Monotonic seq with pong ignored, then gap 2 -> 5
    ws1.receive({ type: "delta", botId: "bot-1", text: "a", seq: 1 });
    ws1.receive({ type: "pong" });
    ws1.receive({ type: "delta", botId: "bot-1", text: "b", seq: 2 });
    ws1.receive({ type: "delta", botId: "bot-1", text: "e", seq: 5 });
    expect(seqGaps).toEqual([[3, 5]]);

    // 1008 (slow_consumer) MUST reconnect, not halt!
    ws1.triggerClose(1008);
    await new Promise((r) => setTimeout(r, 40));
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    expect(reconnectCount).toBe(1);

    // Terminal 4401 stops reconnecting immediately and triggers onAuthError
    ws2.triggerClose(4401);
    await new Promise((r) => setTimeout(r, 50));
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(authErrors).toBe(1);
    expect(states.at(-1)).toBe("closed");

    handle.close();
  });

  test("useBotsStore switches bots with zero WS disconnect, flushes pending rAF delta on cleanup, reconciles out-of-order refetch, and self-heals WS after re-auth", async () => {
    const rafQueue: Array<() => void> = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(0));
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    let fetchCount = 0;
    let resolveSlowFetch: ((res: Response) => void) | null = null;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        // Slow initial snapshot for bot-a
        return await new Promise<Response>((resolve) => {
          resolveSlowFetch = resolve;
        });
      }
      return Response.json({
        ok: true,
        requestId: `req-${fetchCount}`,
        data: {
          messages: [
            {
              id: "m-server-1",
              ts: "2026-12-25T20:00:00.000Z",
              role: "user",
              channel: "dashboard",
              sender: "owner",
              text: "历史消息",
            },
          ],
        },
      });
    }) as typeof fetch;

    const store = useBotsStore.getState();
    store.setServerViews([makeServerView("bot-a"), makeServerView("bot-b")]);
    store.selectBot("bot-a");

    // 1. Connect bot-a (fetch #1 is in-flight slow)
    const cleanupA = store.connectSelectedBot("bot-a");
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0]!;
    expect(ws.url.endsWith("/ws")).toBe(true);
    expect(ws.url).not.toContain("bot=");
    ws.open();
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([{ type: "sub_bot", botId: "bot-a" }]);

    // Live message arrives on WS while slow fetch #1 is still in-flight!
    ws.receive({
      type: "turn_end",
      botId: "bot-a",
      seq: 1,
      botMessage: {
        id: "m-live-ws",
        ts: "2026-12-25T20:00:05.000Z",
        role: "bot",
        channel: "dashboard",
        sender: "bot-a",
        text: "实时到达消息",
      },
    });
    markLiveWrite("bot-a", "m-live-ws", Date.now() + 50);

    // Slow fetch #1 resolves WITHOUT m-live-ws -> ThreadLedger must retain m-live-ws!
    resolveSlowFetch!(
      Response.json({
        ok: true,
        requestId: "req-slow-1",
        data: {
          messages: [
            {
              id: "m-server-old",
              ts: "2026-12-25T19:59:00.000Z",
              role: "user",
              channel: "dashboard",
              sender: "owner",
              text: "较早历史",
            },
          ],
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(useBotsStore.getState().messagesByBot["bot-a"]?.map((m) => m.id)).toEqual([
      "m-server-old",
      "m-live-ws",
    ]);

    // 2. Buffer a delta in rAF, then switch directly to bot-b WITHOUT manually calling cleanupA:
    //    connectSelectedBot("bot-b") must flush bot-a's buffered delta, mark bot-a closed,
    //    and send sub_bot(bot-b) over the SAME open WS with zero disconnect!
    ws.receive({ type: "delta", botId: "bot-a", text: "尾部缓冲字", seq: 2 });
    const cleanupB = store.connectSelectedBot("bot-b");
    expect(ws.closeCalls).toBe(0);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(useBotsStore.getState().connectionStateByBot["bot-a"]).toBe("closed");
    expect(useBotsStore.getState().connectionStateByBot["bot-b"]).toBe("connected");
    expect(useBotsStore.getState().streamStateByBot["bot-a"]?.text).toBe("尾部缓冲字");
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_bot", botId: "bot-a" },
      { type: "sub_bot", botId: "bot-b" },
    ]);

    // Stale in-flight bot-a frame must be dropped and never pollute bot-b
    ws.receive({ type: "delta", botId: "bot-a", text: "迟到旧帧", seq: 3 });
    expect(useBotsStore.getState().streamStateByBot["bot-b"]?.text ?? "").toBe("");

    // 3. On bot-b, simulate 4001 auth close -> connection becomes "closed", then re-auth heals automatically!
    ws.triggerClose(4001);
    expect(useBotsStore.getState().connectionStateByBot["bot-b"]).toBe("closed");

    const fetchBeforeHeal = fetchCount;
    emitAuthState(false);
    expect(MockWebSocket.instances).toHaveLength(2);
    const wsHealed = MockWebSocket.instances[1]!;
    wsHealed.open();
    expect(wsHealed.sent.map((s) => JSON.parse(s))).toEqual([{ type: "sub_bot", botId: "bot-b" }]);
    expect(fetchCount).toBeGreaterThan(fetchBeforeHeal);

    cleanupA();
    cleanupB();
    expect(useBotsStore.getState().connectionStateByBot["bot-b"]).toBe("closed");
    await Promise.resolve();
    expect(wsHealed.closeCalls).toBe(1);
  });

  test("multiplexes workspace events and bot streams on one WS, sends botId on uplink commands, and cleanly unsubscribes", async () => {
    const wsEvents: HubGlobalEvent[] = [];
    const botAEvents: string[] = [];
    const botBEvents: string[] = [];

    const workspaceHandle = connectGlobalEvents("ws-hub", {
      onEvent: (ev) => wsEvents.push(ev),
    });
    const botAHandle = connectBotWs("bot-a", {
      onEvent: (ev) => botAEvents.push(`${ev.type}:${ev.botId}`),
    });

    // Strictly 1 WebSocket shared by workspace + bot
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0]!;
    ws.open();

    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_workspace", workspaceId: "ws-hub" },
      { type: "sub_bot", botId: "bot-a" },
    ]);

    // Uplink commands explicitly carry botId
    botAHandle.send("hello", "queue", "report_first");
    botAHandle.interrupt();
    expect(ws.sent.slice(2).map((s) => JSON.parse(s))).toEqual([
      {
        type: "send",
        botId: "bot-a",
        text: "hello",
        deliveryMode: "queue",
        directPolicy: "report_first",
      },
      { type: "interrupt", botId: "bot-a" },
    ]);

    // Switch Bot A -> Bot B without closing the shared WebSocket
    botAHandle.close();
    const botBHandle = connectBotWs("bot-b", {
      onEvent: (ev) => botBEvents.push(`${ev.type}:${ev.botId}`),
    });
    await Promise.resolve();
    expect(ws.closeCalls).toBe(0);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "sub_bot", botId: "bot-b" });

    // Multiplexed dispatch: workspace_event + bot-b delivered; stale bot-a dropped; ws_connected ignored
    ws.receive({ type: "ws_connected", ts: "2026-12-26T12:00:00.000Z", workspaceId: "ws-hub" });
    ws.receive({
      type: "workspace_event",
      event: { type: "group_message_created", workspaceId: "ws-hub", seq: 7 },
    });
    ws.receive({ type: "delta", botId: "bot-a", text: "stale", seq: 1 });
    ws.receive({ type: "delta", botId: "bot-b", text: "fresh", seq: 1 });

    expect(wsEvents).toEqual([
      { type: "group_message_created", workspaceId: "ws-hub", seq: 7 },
    ]);
    expect(botAEvents).toEqual([]);
    expect(botBEvents).toEqual(["delta:bot-b"]);

    // Closing bot-b sends unsub_bot while keeping socket open for workspace subscription
    botBHandle.close();
    await Promise.resolve();
    expect(ws.closeCalls).toBe(0);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "unsub_bot", botId: "bot-b" });

    // Closing the last subscriber tears down the underlying socket
    workspaceHandle.close();
    await Promise.resolve();
    expect(ws.closeCalls).toBe(1);
  });
});
