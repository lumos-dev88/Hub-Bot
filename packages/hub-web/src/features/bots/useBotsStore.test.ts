import { beforeEach, describe, expect, test } from "bun:test";
import type { ServerBotView } from "./api";
import {
  deriveBotsFromViews,
  deriveChannelsByBot,
  resolveSelectedBotId,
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
    expect(state.streamStateByBot.b1.reasoning).toBe("先检查目录");
    expect(state.streamStateByBot.b1.text).toBe("目录正常");
    expect(state.streamStateByBot.b1.tools).toEqual([
      {
        toolId: "t1",
        name: "ls",
        status: "done",
        summary: "packages/hub-web",
        durationMs: 12,
      },
    ]);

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
      projects: [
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
    expect(state.serverViews[0].projects?.[0].name).toBe("next-proj");
  });
});
