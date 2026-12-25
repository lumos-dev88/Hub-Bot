import { beforeEach, describe, expect, test } from "bun:test";
import type { ServerBotView } from "./api";
import { buildOrgSidebarTree } from "./catalog";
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
