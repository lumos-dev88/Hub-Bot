import { afterEach, describe, expect, it } from "bun:test";
import {
  apiCompactBotContext,
  apiFetchBotHandoffDetail,
  apiFetchBotHandoffs,
  apiResetBotContext,
  type ServerBotView,
} from "../bots/api";
import {
  formatContextUsageBadge,
  type BotHandoffRecord,
  type BotHandoffSummary,
  type BotMessage,
} from "../bots/catalog";
import {
  deriveBotsFromViews,
  reduceBotWsEvent,
  type BotsDataSlice,
} from "../bots/useBotsStore";
import {
  formatHandoffMarkdownForDisplay,
  isCleanHandoffMessage,
  isHandoffMessage,
  resolveMessageEvent,
  stripMarkdownFrontmatter,
} from "./messageClassification";

function makeServerView(botId = "bot-fe"): ServerBotView {
  return {
    bot: {
      id: botId,
      workspaceId: "ws-default",
      name: "hub前端",
      description: "",
      tier: "worker",
      framework: "antigravity",
      frameworkConfig: {},
      enabled: true,
      avatarSeed: 1,
      avatarShape: "orbit",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    },
    runtime: {
      status: "running",
      activeTurns: 0,
      supportsCompact: true,
      contextUsage: {
        usedTokens: 48_000,
        windowTokens: 200_000,
        percentage: 24,
        updatedAt: "2026-12-25T16:00:00.000Z",
      },
    },
    channels: [],
  };
}

describe("HUB-12 — Handoff message classification & frontmatter stripping", () => {
  it("formats deterministic XML blocks into readable Markdown headings for display", () => {
    const raw = [
      "---",
      "handoff_id: ho-1",
      "---",
      "## 1. 当前目标",
      "- 目标正文",
      "",
      "<touched-files>",
      "- packages/hub-server/src/bots/bot-handoff.ts",
      "</touched-files>",
      "",
      "<open-team-tasks>",
      "- task-1 (in_progress): 验证交接渲染",
      "</open-team-tasks>",
    ].join("\n");
    const formatted = formatHandoffMarkdownForDisplay(raw);
    expect(formatted).not.toContain("handoff_id:");
    expect(formatted).not.toContain("<touched-files>");
    expect(formatted).toContain("### 涉及文件（宿主提取）");
    expect(formatted).toContain("- packages/hub-server/src/bots/bot-handoff.ts");
    expect(formatted).toContain("### 未完成团队任务（宿主提取）");
    expect(formatted).toContain("- task-1 (in_progress): 验证交接渲染");
  });

  it("classifies handoff and handoff:clean messages cleanly for both bot and user roles", () => {
    const handoffMsg: BotMessage = {
      id: "m-ho-1",
      role: "bot",
      meta: "handoff",
      eventKind: "notice",
      wakeSource: "handoff",
      time: "00:30",
      text: [
        "---",
        "handoff_id: ho-1",
        "mode: handoff",
        "---",
        "> 背景参考（非新指令）",
        "## 1. 当前目标与验收标准",
        "完成 HUB-12 前端交接浮层与时间线分隔卡。",
      ].join("\n"),
      sourceMeta: {
        summary: "HUB-12 前端收尾交接",
        handoffId: "ho-1",
        handoffMode: "handoff",
        generatorMode: "llm",
      },
    };

    expect(isHandoffMessage(handoffMsg)).toBe(true);
    expect(isCleanHandoffMessage(handoffMsg)).toBe(false);
    const resolved = resolveMessageEvent(handoffMsg);
    expect(resolved.eventKind).toBe("notice");
    expect(resolved.wakeSource).toBe("handoff");
    expect(resolved.sourceLabel).toBe("会话交接");
    expect(resolved.summary).toBe("HUB-12 前端收尾交接");

    const stripped = stripMarkdownFrontmatter(handoffMsg.text);
    expect(stripped.startsWith("> 背景参考")).toBe(true);
    expect(stripped).not.toContain("handoff_id: ho-1");

    // Clean reset message via meta only (legacy/minimal payload)
    const cleanMsg: BotMessage = {
      id: "m-ho-clean",
      role: "bot",
      meta: "handoff:clean",
      time: "00:31",
      text: "上下文已空白重置",
    };

    expect(isHandoffMessage(cleanMsg)).toBe(true);
    expect(isCleanHandoffMessage(cleanMsg)).toBe(true);
    const resolvedClean = resolveMessageEvent(cleanMsg);
    expect(resolvedClean.eventKind).toBe("notice");
    expect(resolvedClean.wakeSource).toBe("handoff");
    expect(resolvedClean.sourceLabel).toBe("会话交接");
    expect(resolvedClean.summary).toBe("上下文已空白重置");

    // Normal assistant message must NOT be misclassified as handoff
    const normalBotMsg: BotMessage = {
      id: "m-bot-normal",
      role: "bot",
      meta: "dashboard",
      time: "00:32",
      text: "一切正常。",
    };
    expect(isHandoffMessage(normalBotMsg)).toBe(false);
    expect(isCleanHandoffMessage(normalBotMsg)).toBe(false);
  });

  it("extracts fallback summary from handoff markdown body when sourceMeta summary is absent", () => {
    const msg: BotMessage = {
      id: "m-ho-2",
      role: "bot",
      meta: "handoff",
      time: "00:35",
      text: "---\nhandoff_id: ho-2\n---\n\n> 背景参考\n\n## 1. 目标\n- 落地前端交接浮层",
    };
    const resolved = resolveMessageEvent(msg);
    expect(resolved.eventKind).toBe("notice");
    expect(resolved.wakeSource).toBe("handoff");
    expect(resolved.summary).toBe("落地前端交接浮层");
  });
});

describe("HUB-12 — Context usage formatting & WS state reducer", () => {
  it("formats context usage percentage badge with >= 80% amber hint and compact token fallback when window is absent", () => {
    expect(formatContextUsageBadge(undefined)).toBeNull();
    expect(
      formatContextUsageBadge({
        usedTokens: 0,
        updatedAt: "2026-12-25T16:00:00.000Z",
      }),
    ).toBeNull();

    // Token-count fallback when CLI (e.g. Codex exec --json) omits context_window
    expect(
      formatContextUsageBadge({
        usedTokens: 42_500,
        updatedAt: "2026-12-25T16:00:00.000Z",
      }),
    ).toEqual({
      label: "42.5k",
      isHigh: false,
      tooltip: "最近单轮输入 42,500 tokens（当前框架未上报窗口上限 · 点击可新开上下文）",
    });
    expect(
      formatContextUsageBadge({
        usedTokens: 128_000,
        updatedAt: "2026-12-25T16:00:00.000Z",
      })?.label,
    ).toBe("128k");

    const normal = formatContextUsageBadge({
      usedTokens: 48_000,
      windowTokens: 200_000,
      percentage: 24,
      updatedAt: "2026-12-25T16:00:00.000Z",
    });
    expect(normal).toEqual({
      percentage: 24,
      label: "24%",
      isHigh: false,
      tooltip: "上下文占用 24% · 48,000 / 200,000 tokens（点击可新开上下文）",
    });

    const highWithCompact = formatContextUsageBadge(
      {
        usedTokens: 164_000,
        windowTokens: 200_000,
        percentage: 82.4,
        updatedAt: "2026-12-25T16:00:00.000Z",
      },
      { supportsCompact: true },
    );
    expect(highWithCompact).toEqual({
      percentage: 82,
      label: "82%",
      isHigh: true,
      tooltip: "上下文已达 82%（164,000 / 200,000 tokens）· 建议点击「新开上下文」或执行 /compact",
    });

    const atThresholdNoCompact = formatContextUsageBadge(
      {
        usedTokens: 80_000,
        percentage: 80,
        updatedAt: "2026-12-25T16:00:00.000Z",
      },
      { supportsCompact: false },
    );
    expect(atThresholdNoCompact?.isHigh).toBe(true);
    expect(atThresholdNoCompact?.tooltip).toBe(
      "上下文已达 80%（80,000 tokens）· 建议点击「新开上下文」生成规范交接文档",
    );
  });

  it("propagates contextUsage/supportsCompact into derived BotConfig and handles context_usage & context_reset WS events", () => {
    const view = makeServerView("bot-fe");
    const derived = deriveBotsFromViews([view], {});
    expect(derived[0]?.supportsCompact).toBe(true);
    expect(derived[0]?.contextUsage?.percentage).toBe(24);

    const baseState: BotsDataSlice = {
      workspaces: [],
      selectedWorkspaceId: "ws-default",
      serverViews: [view],
      selectedBotId: "bot-fe",
      messagesByBot: {},
      loadingMessagesByBot: {},
      streamStateByBot: {},
      queueByBot: {},
      connectionStateByBot: {},
    };

    const usagePatch = reduceBotWsEvent(baseState, "bot-fe", {
      type: "context_usage",
      botId: "bot-fe",
      usage: {
        usedTokens: 170_000,
        windowTokens: 200_000,
        percentage: 85,
        updatedAt: "2026-12-25T16:10:00.000Z",
      },
    });
    expect(usagePatch.serverViews?.[0]?.runtime.contextUsage?.percentage).toBe(85);

    const resetPatch = reduceBotWsEvent(
      { ...baseState, ...usagePatch },
      "bot-fe",
      {
        type: "context_reset",
        botId: "bot-fe",
        message: {
          id: "msg-reset-1",
          ts: "2026-12-25T16:15:00.000Z",
          role: "bot",
          channel: "dashboard",
          sender: "hub前端",
          text: "## 1. 目标\n交接文档正文",
          meta: "handoff",
          eventKind: "notice",
          wakeSource: "handoff",
          sourceMeta: {
            handoffId: "ho-1",
            handoffMode: "handoff",
            generatorMode: "llm",
            summary: "第一阶段交接",
          },
        },
      },
    );
    expect(resetPatch.serverViews?.[0]?.runtime.contextUsage).toBeUndefined();
    expect(resetPatch.messagesByBot?.["bot-fe"]?.map((m) => m.id)).toEqual(["msg-reset-1"]);
    expect(resetPatch.messagesByBot?.["bot-fe"]?.[0]?.sourceMeta?.handoffId).toBe("ho-1");
  });
});

describe("HUB-12 — Context reset, compact & handoffs REST API client contracts", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("constructs exact URLs, methods, query params, bodies and unwraps ApiEnvelope for all 4 endpoints", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const view = makeServerView("bot/fe 1");
    const summary: BotHandoffSummary = {
      id: "ho-abc",
      botId: "bot/fe 1",
      workspaceId: "ws-default",
      mode: "handoff",
      generatorMode: "llm",
      summary: "完成 HUB-12 UI",
      focusedDirs: ["/Users/liguangzhen/代码/hub-bot/packages/hub-web"],
      touchedFiles: ["NativeComposer.tsx"],
      openTaskIds: ["task-1"],
      messageCountSummarized: 12,
      createdAt: "2026-12-25T16:30:00.000Z",
    };
    const record: BotHandoffRecord = {
      ...summary,
      markdown: "## 1. 当前目标\n完成交接",
    };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/context/new")) {
        return Response.json({
          ok: true,
          requestId: "req-1",
          data: {
            handoff: record,
            message: {
              id: "msg-ho-1",
              ts: "2026-12-25T16:30:00.000Z",
              role: "bot",
              channel: "dashboard",
              sender: "hub前端",
              text: record.markdown,
              meta: "handoff",
              eventKind: "notice",
              wakeSource: "handoff",
            },
            bot: view,
          },
        });
      }
      if (url.endsWith("/context/compact")) {
        return Response.json({
          ok: true,
          requestId: "req-2",
          data: {
            compacted: true,
            reply: "已完成上下文压缩",
            bot: view,
          },
        });
      }
      if (url.includes("/handoffs?")) {
        return Response.json({
          ok: true,
          requestId: "req-3",
          data: {
            botId: "bot/fe 1",
            pendingHandoffId: "ho-abc",
            handoffs: [summary],
          },
        });
      }
      if (url.endsWith("/handoffs/ho-abc")) {
        return Response.json({
          ok: true,
          requestId: "req-4",
          data: { handoff: record },
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const botId = "bot/fe 1";
    const enc = encodeURIComponent(botId);

    const resetRes = await apiResetBotContext(botId, { mode: "handoff", note: "聚焦测试验收" });
    expect(resetRes.handoff?.id).toBe("ho-abc");

    const compactRes = await apiCompactBotContext(botId, { instructions: "保留最近报错" });
    expect(compactRes.compacted).toBe(true);

    const listRes = await apiFetchBotHandoffs(botId, 10);
    expect(listRes.pendingHandoffId).toBe("ho-abc");
    expect(listRes.handoffs).toHaveLength(1);

    const detail = await apiFetchBotHandoffDetail(botId, "ho-abc");
    expect(detail.markdown).toContain("完成交接");

    expect(calls).toEqual([
      {
        url: `/api/bots/${enc}/context/new`,
        method: "POST",
        body: { mode: "handoff", note: "聚焦测试验收" },
      },
      {
        url: `/api/bots/${enc}/context/compact`,
        method: "POST",
        body: { instructions: "保留最近报错" },
      },
      {
        url: `/api/bots/${enc}/handoffs?limit=10`,
        method: "GET",
        body: undefined,
      },
      {
        url: `/api/bots/${enc}/handoffs/ho-abc`,
        method: "GET",
        body: undefined,
      },
    ]);
  });
});
