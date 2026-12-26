import { afterEach, describe, expect, it } from "bun:test";
import {
  enqueueBotMessage,
  escalateBotMessage,
  uploadBotImage,
  type ServerBotMessage,
} from "../bots/api";
import {
  MAX_CHAT_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  resolveEscalationSuperior,
  toBotMessageImageRefs,
  validateChatImageFile,
  type BotConfig,
  type BotMessage,
  type BotMessageImage,
} from "../bots/catalog";
import { EMPTY_STREAM, mapServerMessage } from "../bots/useBotsStore";
import {
  classifyToolStep,
  deriveActiveTurnLine,
  describeSettledTurnHeadline,
  formatTurnDurationMs,
  formatTurnDurationSeconds,
  isNearBottom,
  partitionBotMessage,
  stripMarkdownForPreview,
  summarizeWorkStepActivities,
} from "./autoscroll";
import { normalizeHighlightLang } from "./codeHighlight";
import {
  repairTrailingStreamingMarkdown,
  splitStreamingMarkdownBlocks,
  UNSETTLED_BLOCKS,
} from "./markdownBlocks";
import {
  computeThreadContinuity,
  resolveMessageEvent,
} from "./messageClassification";

describe("markdownBlocks (Orca incremental top-level block splitter + remend)", () => {
  it("reuses settled prefix blocks by identity when streaming appends to tail", () => {
    const p1 = "# 标题一\n\n第一段已完成内容。\n\n第二段也已完成。\n\n第三段开始";
    const split1 = splitStreamingMarkdownBlocks(p1);
    expect(split1.whole).toBe(false);
    expect(split1.blocks.length).toBeGreaterThan(UNSETTLED_BLOCKS);

    const p2 = `${p1}继续流式吐字中`;
    const split2 = splitStreamingMarkdownBlocks(p2, split1);
    expect(split2.whole).toBe(false);
    // Settled prefix blocks keep exact object identity so React.memo skips them
    const settledCount = split1.blocks.length - UNSETTLED_BLOCKS;
    for (let i = 0; i < settledCount; i++) {
      expect(split2.blocks[i]).toBe(split1.blocks[i]);
    }
    expect(split2.blocks.at(-1)?.text).toContain("继续流式吐字中");
  });

  it("repairs unclosed inline bold / code / link syntax on trailing streaming chunk", () => {
    const incompleteBold = "正在分析 **核心模块";
    const repaired = repairTrailingStreamingMarkdown(incompleteBold);
    expect(repaired).toContain("**核心模块**");

    const incompleteFence = "```ts\nconst x = 1;";
    const repairedFence = repairTrailingStreamingMarkdown(incompleteFence);
    expect(repairedFence).toContain("const x = 1;");
  });

  it("falls back to whole-document mode when link definitions span blocks", () => {
    const src = "请参考 [文档][ref]\n\n中间段落\n\n[ref]: https://example.com";
    const split = splitStreamingMarkdownBlocks(src);
    expect(split.whole).toBe(true);
    expect(split.blocks).toHaveLength(1);
  });
});

describe("autoscroll, duration formatting, turn status priority & block folding", () => {
  it("computes near-bottom scroll threshold and formats Orca durations accurately", () => {
    expect(isNearBottom(960, 500, 1500)).toBe(true); // 40px from bottom <= 48px
    expect(isNearBottom(800, 500, 1500)).toBe(false); // 200px from bottom > 48px

    expect(formatTurnDurationSeconds(48)).toBe("48s");
    expect(formatTurnDurationSeconds(90)).toBe("1m 30s");
    expect(formatTurnDurationSeconds(3665)).toBe("1h 1m 5s");
    expect(formatTurnDurationMs(400)).toBe("<1s");
    expect(formatTurnDurationMs(48_200)).toBe("48s");
  });

  it("applies Orca priority ladder on live turn activity line (stopping > tool > slow wait > thinking > waiting)", () => {
    const stopping = deriveActiveTurnLine(
      { ...EMPTY_STREAM, isStreaming: true, stopping: true },
      35,
    );
    expect(stopping.label).toContain("正在停止");
    expect(stopping.tone).toBe("warn");

    const runningTool = deriveActiveTurnLine(
      {
        ...EMPTY_STREAM,
        isStreaming: true,
        tools: [{ toolId: "t1", name: "scout_run", status: "running", summary: "3 路并行快筛" }],
      },
      20,
    );
    expect(runningTool.label).toContain("scout_run");
    expect(runningTool.label).toContain("3 路并行快筛");

    const slow15 = deriveActiveTurnLine({ ...EMPTY_STREAM, isStreaming: true }, 18);
    expect(slow15.tone).toBe("blue");
    expect(slow15.showStopButton).toBe(false);

    const slow30 = deriveActiveTurnLine({ ...EMPTY_STREAM, isStreaming: true }, 34);
    expect(slow30.tone).toBe("warn");
    expect(slow30.showStopButton).toBe(true);

    const statusEarly = deriveActiveTurnLine(
      {
        ...EMPTY_STREAM,
        isStreaming: true,
        statusLabel: "正在同步分支…",
      },
      2,
    );
    expect(statusEarly.label).toBe("正在同步分支…");
    expect(statusEarly.tone).toBe("blue");
    expect(statusEarly.showStopButton).toBe(false);

    const statusWait18 = deriveActiveTurnLine(
      {
        ...EMPTY_STREAM,
        isStreaming: true,
        statusLabel: "正在同步分支…",
      },
      18,
    );
    expect(statusWait18.label).toBe("正在同步分支…（已等待 18s）");
    expect(statusWait18.tone).toBe("blue");
    expect(statusWait18.showStopButton).toBe(false);

    const statusWait35 = deriveActiveTurnLine(
      {
        ...EMPTY_STREAM,
        isStreaming: true,
        statusLabel: "正在同步分支…",
      },
      35,
    );
    expect(statusWait35.label).toContain("正在同步分支…");
    expect(statusWait35.label).toContain("已等待 35s");
    expect(statusWait35.label).not.toContain("上游模型响应较慢");
    expect(statusWait35.tone).toBe("warn");
    expect(statusWait35.showStopButton).toBe(true);
  });

  it("folds interleaved reasoning, tool calls, and pre-final notes into workSteps while preserving final prose", () => {
    const modernMsg: BotMessage = {
      id: "m1",
      role: "bot",
      text: "先看下目录。全部修复完成。",
      time: "21:15",
      turnMeta: {
        startedAt: 1000,
        completedAt: 49_000,
        durationMs: 48_000,
        verdict: "completed",
      },
      blocks: [
        { type: "reasoning", text: "定位问题文件", startedAt: 1000, completedAt: 5000 },
        { type: "text", text: "先看下目录。" },
        { type: "tool", toolId: "t1", name: "read_file", status: "done", durationMs: 300 },
        { type: "text", text: "全部修复完成。" },
      ],
    };

    const part = partitionBotMessage(modernMsg);
    expect(part.hasWorkSteps).toBe(true);
    expect(part.toolCount).toBe(1);
    expect(part.workSteps.map((s) => s.kind)).toEqual(["reasoning", "note", "tool"]);
    expect(part.answerText).toBe("全部修复完成。");
    expect(describeSettledTurnHeadline(part)).toBe("已处理 48s");

    // Legacy message without `blocks` / `turnMeta` remains backward compatible
    const legacyMsg: BotMessage = {
      id: "m-old",
      role: "bot",
      text: "旧格式回复",
      reasoning: "旧思考",
      tools: [{ toolId: "t-old", name: "bash", status: "done" }],
      time: "20:00",
    };
    const legacyPart = partitionBotMessage(legacyMsg);
    expect(legacyPart.hasWorkSteps).toBe(true);
    expect(legacyPart.toolCount).toBe(1);
    expect(legacyPart.answerText).toBe("旧格式回复");
    expect(describeSettledTurnHeadline(legacyPart)).toBe("已执行 1 项工具调用");
  });
});

describe("HUB-8 P2 — message source classification, legacy fallback, continuity & store passthrough", () => {
  it("preserves explicit eventKind, wakeSource, threadTaskId, and sourceMeta through mapServerMessage", () => {
    const serverMsg: ServerBotMessage = {
      id: "m-relay-1",
      ts: "2026-12-25T14:00:00.000Z",
      role: "user",
      channel: "mailbox",
      sender: "bot-be",
      text: "后端已完成 wait_mailbox 与 blockedBy 单测。",
      eventKind: "relay",
      wakeSource: "mailbox",
      threadTaskId: "task-hub8-01",
      sourceMeta: {
        fromBotId: "bot-be",
        fromBotName: "hub后端",
        subject: "P0/P1 联调就绪",
        count: 2,
      },
    };

    const mapped = mapServerMessage(serverMsg);
    expect(mapped.eventKind).toBe("relay");
    expect(mapped.wakeSource).toBe("mailbox");
    expect(mapped.threadTaskId).toBe("task-hub8-01");
    expect(mapped.sourceMeta).toEqual(serverMsg.sourceMeta);

    const resolved = resolveMessageEvent(mapped);
    expect(resolved.eventKind).toBe("relay");
    expect(resolved.wakeSource).toBe("mailbox");
    expect(resolved.sourceLabel).toBe("队友来信 · hub后端 (2)");
    expect(resolved.summary).toBe("P0/P1 联调就绪");
    expect(resolved.threadTaskId).toBe("task-hub8-01");

    // Bot reply carrying threadTaskId also preserves it cleanly
    const botReply = mapServerMessage({
      id: "m-bot-1",
      ts: "2026-12-25T14:00:10.000Z",
      role: "bot",
      channel: "mailbox",
      sender: "bot-l1",
      text: "收到，正在汇总验收。",
      threadTaskId: "task-hub8-01",
    });
    expect(botReply.threadTaskId).toBe("task-hub8-01");
  });

  it("infers relay/notice accurately for legacy JSONL messages lacking explicit eventKind", () => {
    const legacyMailbox: BotMessage = {
      id: "old-mail",
      role: "user",
      meta: "mailbox",
      time: "21:00",
      text: '<mailbox_inbox count="1">\n<teammate_message from="项目架构师" summary="派单验收" task_id="task-old-9">\n请核对接口。\n</teammate_message>\n</mailbox_inbox>',
    };
    const rMail = resolveMessageEvent(legacyMailbox);
    expect(rMail.eventKind).toBe("relay");
    expect(rMail.wakeSource).toBe("mailbox");
    expect(rMail.sourceLabel).toBe("队友来信 · 项目架构师");
    expect(rMail.summary).toBe("派单验收");
    expect(rMail.threadTaskId).toBe("task-old-9");

    const legacyPeer: BotMessage = {
      id: "old-peer",
      role: "user",
      meta: "peer-bot",
      time: "21:01",
      text: "请只读核对字段",
      collab: {
        direction: "inbound",
        peerBotId: "bot-be",
        peerBotName: "hub后端",
        mode: "consult",
        goal: "核对 API 信封",
        scopedDirs: [],
        status: "done",
      },
    };
    const rPeer = resolveMessageEvent(legacyPeer);
    expect(rPeer.eventKind).toBe("relay");
    expect(rPeer.wakeSource).toBe("peer-bot");
    expect(rPeer.sourceLabel).toBe("跨 Bot 协同 · hub后端");
    expect(rPeer.summary).toBe("核对 API 信封");

    const legacyActionReply: BotMessage = {
      id: "old-act",
      role: "user",
      meta: "action-reply",
      time: "21:02",
      text: "同意上线，请直接合并。",
    };
    expect(resolveMessageEvent(legacyActionReply)).toMatchObject({
      eventKind: "relay",
      wakeSource: "action-reply",
      sourceLabel: "待处理回复",
    });

    const legacyScout: BotMessage = {
      id: "old-scout",
      role: "user",
      meta: "scout",
      time: "21:03",
      text: "<scout_batch_result>\n已完成 3 路并行快筛\n</scout_batch_result>",
    };
    expect(resolveMessageEvent(legacyScout)).toMatchObject({
      eventKind: "notice",
      wakeSource: "scout",
      sourceLabel: "快筛完成",
      summary: "已完成 3 路并行快筛",
    });

    const legacyTimer: BotMessage = {
      id: "old-timer",
      role: "user",
      meta: "timer",
      time: "21:04",
      text: "【定时提醒】复盘晚间回归",
    };
    expect(resolveMessageEvent(legacyTimer)).toMatchObject({
      eventKind: "notice",
      wakeSource: "timer",
      sourceLabel: "定时唤醒",
    });

    const legacyAnnouncement: BotMessage = {
      id: "old-ann",
      role: "user",
      meta: "announcement",
      time: "21:05",
      text: "<workspace_announcements>\n新规范已发布\n</workspace_announcements>",
    };
    expect(resolveMessageEvent(legacyAnnouncement)).toMatchObject({
      eventKind: "notice",
      wakeSource: "announcement",
      sourceLabel: "项目公告",
      summary: "新规范已发布",
    });

    const normalHuman: BotMessage = {
      id: "human-1",
      role: "user",
      meta: "dashboard",
      time: "21:06",
      text: "帮我看看今天的工作进度",
    };
    expect(resolveMessageEvent(normalHuman).eventKind).toBe("user");
  });

  it("computes contiguous threadTaskId continuity chains without linking isolated or different tasks", () => {
    const msgs: BotMessage[] = [
      { id: "1", role: "user", meta: "dashboard", time: "21:00", text: "你好" },
      {
        id: "2",
        role: "user",
        eventKind: "relay",
        wakeSource: "mailbox",
        threadTaskId: "task-A",
        time: "21:01",
        text: "派单 A",
      },
      { id: "3", role: "bot", threadTaskId: "task-A", time: "21:02", text: "执行中 A" },
      {
        id: "4",
        role: "user",
        eventKind: "relay",
        wakeSource: "mailbox",
        threadTaskId: "task-A",
        time: "21:03",
        text: "补充要求 A",
      },
      { id: "5", role: "bot", threadTaskId: "task-A", time: "21:04", text: "已完成 A" },
      // Isolated single message with task-B should not render a multi-row chain rail
      {
        id: "6",
        role: "user",
        eventKind: "relay",
        wakeSource: "mailbox",
        threadTaskId: "task-B",
        time: "21:05",
        text: "独立通知 B",
      },
      { id: "7", role: "user", meta: "dashboard", time: "21:06", text: "谢谢" },
    ];

    const chain = computeThreadContinuity(msgs);
    expect(chain[0]).toEqual({
      inChain: false,
      isChainStart: false,
      connectsPrev: false,
      connectsNext: false,
    });
    expect(chain[1]).toEqual({
      threadTaskId: "task-A",
      inChain: true,
      isChainStart: true,
      connectsPrev: false,
      connectsNext: true,
    });
    expect(chain[2]).toEqual({
      threadTaskId: "task-A",
      inChain: true,
      isChainStart: false,
      connectsPrev: true,
      connectsNext: true,
    });
    expect(chain[3]).toEqual({
      threadTaskId: "task-A",
      inChain: true,
      isChainStart: false,
      connectsPrev: true,
      connectsNext: true,
    });
    expect(chain[4]).toEqual({
      threadTaskId: "task-A",
      inChain: true,
      isChainStart: false,
      connectsPrev: true,
      connectsNext: false,
    });
    expect(chain[5]).toEqual({
      threadTaskId: "task-B",
      inChain: false,
      isChainStart: false,
      connectsPrev: false,
      connectsNext: false,
    });
    expect(chain[6]?.inChain).toBe(false);
  });

  it("extracts sender, taskId, and clean summary from legacy mailbox displayText without repeating prefix", () => {
    const legacyMailbox: BotMessage = {
      id: "m-legacy-mail",
      role: "user",
      meta: "mailbox",
      time: "18:30",
      text: "✉ [来自 项目架构师] [任务派单 task-my2mkn2e-b87779] [Phase 5] 项目内置 AI 可定义多维表格引擎",
    };
    const resolved = resolveMessageEvent(legacyMailbox);
    expect(resolved.eventKind).toBe("relay");
    expect(resolved.wakeSource).toBe("mailbox");
    expect(resolved.sourceLabel).toBe("队友来信 · 项目架构师");
    expect(resolved.threadTaskId).toBe("task-my2mkn2e-b87779");
    expect(resolved.summary).toBe("[Phase 5] 项目内置 AI 可定义多维表格引擎");
  });
});

function makeBot(overrides: Partial<BotConfig> & { id: string }): BotConfig {
  return {
    workspaceId: "ws-hub",
    name: `Bot ${overrides.id}`,
    description: "",
    tier: "worker",
    framework: "antigravity",
    frameworkConfig: {},
    channels: [],
    status: "running",
    enabled: true,
    avatarSeed: 1,
    avatarShape: "orbit",
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    messages: [],
    ...overrides,
  };
}

describe("HUB-9 — resolveEscalationSuperior & queue/escalate API contracts", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("resolves escalation superior strictly within same workspace with leader fallback", () => {
    const leaderA = makeBot({ id: "l1-a", name: "架构师A", tier: "leader", workspaceId: "ws-a" });
    const leadA = makeBot({
      id: "l2-a",
      name: "前端主管A",
      tier: "lead",
      workspaceId: "ws-a",
      reportsTo: "l1-a",
    });
    const pausedLeadA = makeBot({
      id: "l2-paused",
      name: "暂停主管",
      tier: "lead",
      workspaceId: "ws-a",
      enabled: false,
      status: "paused",
    });
    const workerReportsToLead = makeBot({
      id: "w-1",
      name: "前端员工",
      tier: "worker",
      workspaceId: "ws-a",
      reportsTo: "l2-a",
    });
    const workerReportsToPaused = makeBot({
      id: "w-2",
      name: "后端员工",
      tier: "worker",
      workspaceId: "ws-a",
      reportsTo: "l2-paused",
    });
    const workerCrossWsRef = makeBot({
      id: "w-3",
      name: "跨项目引用员工",
      tier: "worker",
      workspaceId: "ws-b",
      reportsTo: "l2-a", // points to ws-a — must NOT leak across workspaces!
    });
    const workerAlone = makeBot({
      id: "w-alone",
      name: "孤立员工",
      tier: "worker",
      workspaceId: "ws-c",
    });
    const selfRefWorker = makeBot({
      id: "w-self",
      name: "自引用",
      tier: "worker",
      workspaceId: "ws-c",
      reportsTo: "w-self",
    });

    const pool = [
      leaderA,
      leadA,
      pausedLeadA,
      workerReportsToLead,
      workerReportsToPaused,
      workerCrossWsRef,
      workerAlone,
      selfRefWorker,
    ];

    // 1) L1 leader always returns null
    expect(resolveEscalationSuperior(leaderA, pool)).toBeNull();
    // 2) Same-workspace enabled reportsTo takes priority over leader
    expect(resolveEscalationSuperior(workerReportsToLead, pool)?.id).toBe("l2-a");
    // 3) Lead reporting to L1 resolves to L1
    expect(resolveEscalationSuperior(leadA, pool)?.id).toBe("l1-a");
    // 4) Disabled reportsTo falls back to same-workspace enabled leader
    expect(resolveEscalationSuperior(workerReportsToPaused, pool)?.id).toBe("l1-a");
    // 5) Cross-workspace isolation: ws-b has no leader and cannot resolve ws-a's l2-a
    expect(resolveEscalationSuperior(workerCrossWsRef, pool)).toBeNull();
    // 6) No enabled superior or self-reference returns null
    expect(resolveEscalationSuperior(workerAlone, pool)).toBeNull();
    expect(resolveEscalationSuperior(selfRefWorker, pool)).toBeNull();
  });

  it("passes directPolicy in enqueueBotMessage and unwraps escalateBotMessage ApiEnvelope", async () => {
    const requests: Array<{ url: string; method?: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method: init?.method, body });

      if (url === "/api/bots/bot-fe/queue") {
        return Response.json({
          ok: true,
          requestId: "req-q-1",
          data: {
            items: [
              {
                id: "q-1",
                text: "特批直接修",
                channel: "dashboard",
                sender: "owner",
                deliveryMode: "steer",
                directPolicy: "direct_execute",
                queuedAt: "2026-12-25T14:35:00.000Z",
              },
            ],
            pausedReason: null,
          },
        });
      }

      if (url === "/api/bots/bot-fe/escalate") {
        return Response.json(
          {
            ok: true,
            requestId: "req-esc-1",
            data: {
              mail: {
                id: "mail-1",
                ts: "2026-12-25T14:36:00.000Z",
                fromBotId: "bot-fe",
                fromBotName: "hub前端",
                fromTier: "worker",
                toBotId: "bot-l1",
                toBotName: "项目架构师",
                kind: "proposal",
                subject: "前端方案转报",
                body: "已整理完方案",
                hopCount: 1,
                status: "unread",
              },
              delivered: true,
              waking: true,
              superiorBotId: "bot-l1",
              superiorBotName: "项目架构师",
              superiorTier: "leader",
              chain: [{ botId: "bot-l1", name: "项目架构师", tier: "leader" }],
            },
          },
          { status: 201 },
        );
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const queueRes = await enqueueBotMessage("bot-fe", "特批直接修", "steer", "direct_execute");
    expect(queueRes.items[0]?.directPolicy).toBe("direct_execute");
    expect(requests[0]).toEqual({
      url: "/api/bots/bot-fe/queue",
      method: "POST",
      body: {
        text: "特批直接修",
        deliveryMode: "steer",
        directPolicy: "direct_execute",
      },
    });

    const escRes = await escalateBotMessage("bot-fe", {
      messageId: "msg-42",
      deliveryMode: "wakeup",
    });
    expect(escRes.delivered).toBe(true);
    expect(escRes.waking).toBe(true);
    expect(escRes.superiorBotName).toBe("项目架构师");
    expect(requests[1]).toEqual({
      url: "/api/bots/bot-fe/escalate",
      method: "POST",
      body: {
        messageId: "msg-42",
        deliveryMode: "wakeup",
      },
    });
  });
});

describe("HUB-10 — multimodal image validation, upload FormData, slim refs & message mapping", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("validates chat image MIME allowlist, rejects svg, empty, oversized, and count overflow", () => {
    expect(validateChatImageFile({ type: "image/png", size: 1024 })).toEqual({
      ok: true,
      mimeType: "image/png",
    });
    expect(validateChatImageFile({ type: "IMAGE/JPEG", size: 2048 })).toEqual({
      ok: true,
      mimeType: "image/jpeg",
    });
    expect(validateChatImageFile({ type: "image/webp", size: MAX_CHAT_IMAGE_BYTES })).toEqual({
      ok: true,
      mimeType: "image/webp",
    });
    expect(validateChatImageFile({ type: "image/gif", size: 512 }, MAX_IMAGES_PER_MESSAGE - 1)).toEqual({
      ok: true,
      mimeType: "image/gif",
    });

    // Reject SVG explicitly
    const svgRes = validateChatImageFile({ type: "image/svg+xml", size: 256 });
    expect(svgRes.ok).toBe(false);
    if (!svgRes.ok) expect(svgRes.error).toContain("SVG");

    // Reject unsupported MIME
    const pdfRes = validateChatImageFile({ type: "application/pdf", size: 256 });
    expect(pdfRes.ok).toBe(false);

    // Reject empty file
    const emptyRes = validateChatImageFile({ type: "image/png", size: 0 });
    expect(emptyRes.ok).toBe(false);

    // Reject > 8MB
    const bigRes = validateChatImageFile({ type: "image/png", size: MAX_CHAT_IMAGE_BYTES + 1 });
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) expect(bigRes.error).toContain("8 MB");

    // Reject count >= 4
    const countRes = validateChatImageFile(
      { type: "image/png", size: 1024 },
      MAX_IMAGES_PER_MESSAGE,
    );
    expect(countRes.ok).toBe(false);
    if (!countRes.ok) expect(countRes.error).toContain("4");
  });

  it("uploads image via multipart FormData without JSON Content-Type and unwraps ApiEnvelope", async () => {
    let capturedUrl = "";
    let capturedMethod = "";
    let capturedHeaders: HeadersInit | undefined;
    let capturedBody: BodyInit | null | undefined;

    const uploadedImage: BotMessageImage = {
      id: "img-01",
      fileName: "1735123456-ab12cd34.png",
      mimeType: "image/png",
      sizeBytes: 4,
      name: "ui-bug.png",
      url: "/api/bots/bot-fe/media/1735123456-ab12cd34.png",
    };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      capturedMethod = init?.method ?? "";
      capturedHeaders = init?.headers;
      capturedBody = init?.body;

      return Response.json(
        {
          ok: true,
          requestId: "req-upload-1",
          data: { image: uploadedImage },
        },
        { status: 201 },
      );
    }) as typeof fetch;

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "ui-bug.png", {
      type: "image/png",
    });
    const result = await uploadBotImage("bot-fe", file);

    expect(result).toEqual(uploadedImage);
    expect(capturedUrl).toBe("/api/bots/bot-fe/media");
    expect(capturedMethod).toBe("POST");
    expect(capturedBody instanceof FormData).toBe(true);
    const formFile = (capturedBody as FormData).get("file");
    expect(formFile instanceof File).toBe(true);
    expect((formFile as File).name).toBe("ui-bug.png");

    // Must NOT override multipart boundary with application/json
    const headerRecord = (capturedHeaders ?? {}) as Record<string, string>;
    expect(headerRecord["Content-Type"]).toBeUndefined();
    expect(headerRecord["content-type"]).toBeUndefined();
  });

  it("strips extra image fields down to slim { fileName, name } refs in enqueueBotMessage", async () => {
    const fullImages: BotMessageImage[] = [
      {
        id: "img-01",
        fileName: "1735123456-ab12cd34.png",
        mimeType: "image/png",
        sizeBytes: 2048,
        name: "screen.png",
        url: "/api/bots/bot-fe/media/1735123456-ab12cd34.png",
      },
      {
        id: "img-02",
        fileName: "1735123457-ef56gh78.webp",
        mimeType: "image/webp",
        sizeBytes: 1024,
        url: "/api/bots/bot-fe/media/1735123457-ef56gh78.webp",
      },
    ];

    expect(toBotMessageImageRefs(fullImages)).toEqual([
      { fileName: "1735123456-ab12cd34.png", name: "screen.png" },
      { fileName: "1735123457-ef56gh78.webp" },
    ]);

    let sentBody: unknown;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      sentBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      return Response.json({
        ok: true,
        requestId: "req-q-img",
        data: {
          items: [
            {
              id: "q-img-1",
              text: "",
              channel: "dashboard",
              sender: "owner",
              deliveryMode: "queue",
              images: fullImages,
              queuedAt: "2026-12-25T15:00:00.000Z",
            },
          ],
          pausedReason: null,
        },
      });
    }) as typeof fetch;

    const res = await enqueueBotMessage("bot-fe", "", "queue", undefined, fullImages);
    expect(res.items[0]?.images).toEqual(fullImages);
    expect(sentBody).toEqual({
      text: "",
      deliveryMode: "queue",
      images: [
        { fileName: "1735123456-ab12cd34.png", name: "screen.png" },
        { fileName: "1735123457-ef56gh78.webp" },
      ],
    });
  });

  it("preserves images array cleanly in mapServerMessage", () => {
    const imgs: BotMessageImage[] = [
      {
        id: "img-99",
        fileName: "1735123999-aabbccdd.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 4096,
        name: "photo.jpg",
        url: "/api/bots/bot-fe/media/1735123999-aabbccdd.jpg",
      },
    ];
    const mapped = mapServerMessage({
      id: "m-img-1",
      ts: "2026-12-25T15:05:00.000Z",
      role: "user",
      channel: "dashboard",
      sender: "owner",
      text: "",
      images: imgs,
    });
    expect(mapped.images).toEqual(imgs);

    const mappedWithoutImages = mapServerMessage({
      id: "m-text-1",
      ts: "2026-12-25T15:06:00.000Z",
      role: "user",
      channel: "dashboard",
      sender: "owner",
      text: "纯文本",
      images: [],
    });
    expect(mappedWithoutImages.images).toBeUndefined();
  });
});

describe("Chat UI P0 — semantic tool classification, activity summary, reasoning preview & Shiki lang normalization", () => {
  it("classifies tool names into semantic categories and aggregates Chinese activity phrases", () => {
    expect(classifyToolStep("File packages/hub-web/src/App.tsx")).toBe("read");
    expect(classifyToolStep("edit_file")).toBe("edit");
    expect(classifyToolStep("grep_search")).toBe("search");
    expect(classifyToolStep("./packages/hub-web/node_modules/.bin/tsc -b")).toBe("command");
    expect(classifyToolStep("MCP Tool send_message")).toBe("mcp");
    expect(classifyToolStep("Run update_steps")).toBe("context");
    expect(classifyToolStep("delegate")).toBe("subagent");
    expect(classifyToolStep("search_web")).toBe("web");

    expect(
      summarizeWorkStepActivities([
        { kind: "reasoning", key: "r1", text: "分析代码" },
      ]),
    ).toBe("已完成分析");

    expect(
      summarizeWorkStepActivities([
        { kind: "tool", key: "t1", toolId: "1", name: "File a.ts", status: "done" },
        { kind: "tool", key: "t2", toolId: "2", name: "bun test", status: "done" },
      ]),
    ).toBe("读取文件并执行命令");

    expect(
      summarizeWorkStepActivities([
        { kind: "tool", key: "t1", toolId: "1", name: "grep", status: "done" },
        { kind: "tool", key: "t2", toolId: "2", name: "File a.ts", status: "done" },
        { kind: "tool", key: "t3", toolId: "3", name: "edit_file", status: "done" },
        { kind: "tool", key: "t4", toolId: "4", name: "bun test", status: "done" },
      ]),
    ).toBe("搜索代码、读取文件、编辑文件等");
  });

  it("strips Markdown inline markers for reasoning single-line preview and normalizes highlight languages", () => {
    const preview = stripMarkdownForPreview(
      "第一段内容。\n\n## **定位问题** 检查 `TurnWorkAccordion.tsx` 溢出",
    );
    expect(preview).toBe("定位问题 检查 TurnWorkAccordion.tsx 溢出");

    expect(normalizeHighlightLang("ts")).toBe("typescript");
    expect(normalizeHighlightLang("language-bash")).toBe("shellscript");
    expect(normalizeHighlightLang("py")).toBe("python");
    expect(normalizeHighlightLang("unknown-lang-xyz")).toBeNull();
  });
});
