import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  HubApiClientError,
  resetAuthEventState,
  setDashboardBearerToken,
} from "@/lib/auth-api";
import type { BotConfig, BotMessage } from "@/features/bots/catalog";
import { resolveMessageEvent } from "@/features/native-chat/messageClassification";
import {
  GLOBAL_GROUP_CHANNEL_ID,
  apiCloseGroupTopic,
  apiFetchGroupChannels,
  apiFetchGroupMessages,
  apiPostGroupMessage,
  apiSummarizeGroupTopic,
  applyGroupMentionSelection,
  detectGroupMentionTrigger,
  extractGroupMentionNames,
  hasGroupMentionAll,
  isGroupMentionAllQuery,
  tokenizeGroupMessageText,
  type GroupBotCursorStatus,
  type GroupChannelSummary,
  type GroupDiscussionTopic,
  type GroupMessageRecord,
} from "./api";
import {
  deriveGroupChannels,
  getChannelScopedBots,
  resolveBotDepartmentLeaderId,
} from "./group-channels";
import { ProjectGroupView } from "./ProjectGroupView";
import { useDesktopStore } from "./useDesktopStore";

const originalFetch = globalThis.fetch;

function envelopeOk<T>(data: T, status = 200, requestId = "req_grp_1"): Response {
  return Response.json(
    { ok: true, data, requestId },
    { status, headers: { "X-Request-Id": requestId } },
  );
}

function envelopeError(status: number, code: string, message: string): Response {
  return Response.json(
    { ok: false, error: { code, message }, requestId: "req_grp_err" },
    { status },
  );
}

function sampleGroupMessage(seq = 1, overrides: Partial<GroupMessageRecord> = {}): GroupMessageRecord {
  return {
    id: `grp-${seq}`,
    seq,
    workspaceId: "ws-hub",
    senderType: "human",
    senderId: "human",
    senderName: "老板",
    senderTier: "human",
    kind: "update",
    text: `同步进展 #${seq}`,
    mentions: [],
    mentionNames: [],
    hopCount: 1,
    ts: "2026-12-25T20:20:00.000Z",
    ...overrides,
  };
}

function sampleMember(
  botId: string,
  botName: string,
  unreadCount = 0,
): GroupBotCursorStatus {
  return {
    botId,
    botName,
    tier: "worker",
    enabled: true,
    lastReadSeq: unreadCount === 0 ? 2 : 1,
    unreadCount,
    synced: unreadCount === 0,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  setDashboardBearerToken("");
  resetAuthEventState();
  useDesktopStore.getState().reset();
});

describe("HUB-18 — Project Sync Group REST API, @mention helpers, SSE badge & classification", () => {
  test("1) apiFetchGroupMessages and apiPostGroupMessage obey contract/hub-18-v1 ApiEnvelope & 423 lock", async () => {
    const seen: Array<{ method: string; url: string; body?: unknown }> = [];
    const msg1 = sampleGroupMessage(1, {
      text: "HUB-18 前端就绪，@项目架构师 验收",
      mentions: ["bot-l1"],
      mentionNames: ["项目架构师"],
      blackboardRefs: ["contract/hub-18-v1"],
    });
    const members = [
      sampleMember("bot-l1", "项目架构师", 0),
      sampleMember("bot-be", "hub后端", 1),
    ];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({ method, url, body });

      if (url === "/api/workspaces/ws-hub/group/messages?sinceSeq=0&limit=50" && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-hub",
          latestSeq: 1,
          messages: [msg1],
          members,
        });
      }
      if (url === "/api/workspaces/ws-hub/group/messages" && method === "POST") {
        if ((body as { text?: string })?.text === "__LOCKED__") {
          return envelopeError(423, "HUB_LOCKED", "Hub 已锁定");
        }
        return envelopeOk(
          {
            message: msg1,
            latestSeq: 1,
            wokenBotIds: ["bot-l1"],
            wakeSkipped: [],
          },
          201,
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const listRes = await apiFetchGroupMessages("ws-hub", { sinceSeq: 0, limit: 50 });
    expect(listRes.latestSeq).toBe(1);
    expect(listRes.messages).toHaveLength(1);
    expect(listRes.members[1]?.unreadCount).toBe(1);

    const postRes = await apiPostGroupMessage("ws-hub", {
      text: "HUB-18 前端就绪，@项目架构师 验收",
      kind: "decision",
      mentions: ["bot-l1"],
      blackboardRefs: ["contract/hub-18-v1"],
    });
    expect(postRes.wokenBotIds).toEqual(["bot-l1"]);
    expect(postRes.latestSeq).toBe(1);

    await expect(apiPostGroupMessage("ws-hub", { text: "__LOCKED__" })).rejects.toBeInstanceOf(
      HubApiClientError,
    );

    expect(seen[0]).toEqual({
      method: "GET",
      url: "/api/workspaces/ws-hub/group/messages?sinceSeq=0&limit=50",
      body: undefined,
    });
    expect(seen[1]).toEqual({
      method: "POST",
      url: "/api/workspaces/ws-hub/group/messages",
      body: {
        text: "HUB-18 前端就绪，@项目架构师 验收",
        kind: "decision",
        mentions: ["bot-l1"],
        blackboardRefs: ["contract/hub-18-v1"],
      },
    });
  });

  test("2) @mention trigger detection, replacement, enabled-bot extraction, and highlight tokenization", () => {
    // Trigger detection
    expect(detectGroupMentionTrigger("@架", 2)).toEqual({ query: "架", triggerIndex: 0 });
    expect(detectGroupMentionTrigger("请看下 @hub", 8)).toEqual({ query: "hub", triggerIndex: 4 });
    // Email address must NOT trigger mention popover
    expect(detectGroupMentionTrigger("联系 foo@bar.com", 16)).toBeNull();

    // Selection replacement
    const replaced = applyGroupMentionSelection("请看下 @hub 测试", 8, 4, "hub后端");
    expect(replaced.nextValue).toBe("请看下 @hub后端  测试");
    expect(replaced.nextCursor).toBe(11);

    // Extract enabled workspace mentions (ignore paused/disabled, deduplicate, ignore email)
    const bots = [
      { id: "b1", name: "项目架构师", enabled: true, status: "running" },
      { id: "b2", name: "hub后端", enabled: true, status: "running" },
      { id: "b3", name: "暂停员工", enabled: false, status: "paused" },
    ];
    const extracted = extractGroupMentionNames(
      "发给 dev@example.com，@项目架构师 和 @hub后端 以及 @项目架构师 和 @暂停员工",
      bots,
    );
    expect(extracted).toEqual([
      { id: "b1", name: "项目架构师" },
      { id: "b2", name: "hub后端" },
    ]);

    // Highlight tokenization
    const tokens = tokenizeGroupMessageText("同步完成 @项目架构师，邮箱 a@b.com 不高亮 @未知", [
      "项目架构师",
    ]);
    expect(tokens).toEqual([
      { type: "text", value: "同步完成 " },
      { type: "mention", value: "@项目架构师" },
      { type: "text", value: "，邮箱 a@b.com 不高亮 @未知" },
    ]);
  });

  test("3) SSE group_message_created refreshes messages, increments unread outside group view, clears on entering group, and discards stale slow refreshes", async () => {
    let callCount = 0;
    let resolveSlow: ((res: Response) => void) | null = null;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.startsWith("/api/workspaces/ws-hub/group/messages")) {
        callCount += 1;
        if (callCount === 2) {
          return await new Promise<Response>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return envelopeOk({
          workspaceId: "ws-hub",
          latestSeq: callCount,
          messages: [sampleGroupMessage(callCount, { text: `最新消息 #${callCount}` })],
          members: [sampleMember("bot-l1", "项目架构师", 0)],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = useDesktopStore.getState();
    useDesktopStore.setState({ activeWorkspaceId: "ws-hub", activeView: "chat" });

    // Cross-workspace event must be ignored
    store.handleGlobalEvent("ws-hub", {
      type: "group_message_created",
      ts: "2026-12-25T20:21:00.000Z",
      workspaceId: "ws-other",
      messageId: "grp-other",
      seq: 99,
      senderName: "别人",
      mentions: [],
    });
    expect(useDesktopStore.getState().groupUnreadCount).toBe(0);
    expect(callCount).toBe(0);

    // Same-workspace event while in "chat" increments unread badge & triggers refresh
    store.handleGlobalEvent("ws-hub", {
      type: "group_message_created",
      ts: "2026-12-25T20:21:05.000Z",
      workspaceId: "ws-hub",
      messageId: "grp-1",
      seq: 1,
      senderName: "hub后端",
      mentions: [],
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(useDesktopStore.getState().groupUnreadCount).toBe(1);
    expect(useDesktopStore.getState().counts.groupUnreadCount).toBe(1);
    expect(useDesktopStore.getState().groupLatestSeq).toBe(1);

    // Out-of-order refresh protection: call #2 is slow, call #3 resolves immediately with seq=3
    const slowRefresh = useDesktopStore.getState().refreshGroupMessages("ws-hub");
    const fastRefresh = useDesktopStore.getState().refreshGroupMessages("ws-hub");
    await fastRefresh;
    expect(useDesktopStore.getState().groupLatestSeq).toBe(3);

    // Resolve slow call #2 with stale seq=2 -> must be discarded by per-slice generation counter!
    resolveSlow!(
      envelopeOk({
        workspaceId: "ws-hub",
        latestSeq: 2,
        messages: [sampleGroupMessage(2, { text: "旧慢响应 #2" })],
        members: [],
      }),
    );
    await slowRefresh;
    expect(useDesktopStore.getState().groupLatestSeq).toBe(3);
    expect(useDesktopStore.getState().groupMessages[0]?.text).toBe("最新消息 #3");

    // Entering "group" view clears unread count immediately
    useDesktopStore.getState().setActiveView("group");
    expect(useDesktopStore.getState().groupUnreadCount).toBe(0);
    expect(useDesktopStore.getState().counts.groupUnreadCount).toBe(0);

    // Receiving SSE while already inside "group" view must keep unread at 0
    useDesktopStore.getState().handleGlobalEvent("ws-hub", {
      type: "group_message_created",
      ts: "2026-12-25T20:22:00.000Z",
      workspaceId: "ws-hub",
      messageId: "grp-5",
      seq: 5,
      senderName: "项目架构师",
      mentions: ["bot-fe"],
    });
    expect(useDesktopStore.getState().groupUnreadCount).toBe(0);
  });

  test("4) messageClassification identifies wakeSource='group-mention' and meta='group' as relay / 群聊点名", () => {
    const explicitMsg: BotMessage = {
      id: "m-grp-1",
      role: "user",
      text: "在项目同步群里点名了你，请看下进展。",
      time: "04:20",
      eventKind: "relay",
      wakeSource: "group-mention",
      sourceMeta: {
        fromBotName: "项目架构师",
        subject: "群聊同步确认",
      },
    };
    const r1 = resolveMessageEvent(explicitMsg);
    expect(r1.eventKind).toBe("relay");
    expect(r1.wakeSource).toBe("group-mention");
    expect(r1.sourceLabel).toBe("群聊点名");
    expect(r1.summary).toBe("群聊同步确认");

    const metaFallbackMsg: BotMessage = {
      id: "m-grp-2",
      role: "user",
      meta: "group",
      text: "@hub前端 确认一下同步群顶栏样式",
      time: "04:21",
    };
    const r2 = resolveMessageEvent(metaFallbackMsg);
    expect(r2.eventKind).toBe("relay");
    expect(r2.wakeSource).toBe("group-mention");
    expect(r2.sourceLabel).toBe("群聊点名");
  });

  test("5) HUB-20 — @全员 autocomplete filter, detection, and mention_all tokenization", () => {
    // Autocomplete filter supports empty, @全, @all, @所, @everyone (case-insensitive)
    expect(isGroupMentionAllQuery("")).toBe(true);
    expect(isGroupMentionAllQuery("全")).toBe(true);
    expect(isGroupMentionAllQuery("全员")).toBe(true);
    expect(isGroupMentionAllQuery("all")).toBe(true);
    expect(isGroupMentionAllQuery("ALL")).toBe(true);
    expect(isGroupMentionAllQuery("所")).toBe(true);
    expect(isGroupMentionAllQuery("everyone")).toBe(true);
    expect(isGroupMentionAllQuery("hub后端")).toBe(false);

    // Selection inserts `@全员 `
    const inserted = applyGroupMentionSelection("请 @全 讨论方案", 4, 2, "全员");
    expect(inserted.nextValue).toBe("请 @全员  讨论方案");
    expect(inserted.nextCursor).toBe(6);

    // Detection respects email boundaries
    expect(hasGroupMentionAll("@全员 请同步进度")).toBe(true);
    expect(hasGroupMentionAll("同步给 @all 和 @hub后端")).toBe(true);
    expect(hasGroupMentionAll("请 @所有人 看一下")).toBe(true);
    expect(hasGroupMentionAll("请 @EVERYONE 确认")).toBe(true);
    expect(hasGroupMentionAll("联系 team@all.com")).toBe(false);
    expect(hasGroupMentionAll("仅点名 @hub后端")).toBe(false);

    // Tokenization highlights authorized @全员 as `mention_all`, individual mentions as `mention`
    const tokensAuthorized = tokenizeGroupMessageText(
      "@全员 开启圆桌讨论，同时抄送 @hub后端（邮箱 a@all.com 忽略）",
      ["hub后端"],
      true,
    );
    expect(tokensAuthorized).toEqual([
      { type: "mention_all", value: "@全员" },
      { type: "text", value: " 开启圆桌讨论，同时抄送 " },
      { type: "mention", value: "@hub后端" },
      { type: "text", value: "（邮箱 a@all.com 忽略）" },
    ]);

    // Unauthorized @全员 (mentionAll = false) degrades to plain text
    const tokensDowngraded = tokenizeGroupMessageText("@全员 不应高亮广播", [], false);
    expect(tokensDowngraded).toEqual([{ type: "text", value: "@全员 不应高亮广播" }]);
  });

  test("6) HUB-20 — Discussion topic lifecycle: activeTopics, summarize/close REST APIs & store actions, group_topic_updated SSE", async () => {
    const sampleTopic = (
      overrides: Partial<GroupDiscussionTopic> = {},
    ): GroupDiscussionTopic => ({
      id: "topic-1",
      workspaceId: "ws-hub",
      title: "方案评审圆桌",
      openingMessageId: "grp-10",
      openingSeq: 10,
      initiatorType: "human",
      initiatorId: "human",
      initiatorName: "老板",
      moderatorBotId: "bot-l1",
      moderatorBotName: "项目架构师",
      round: 1,
      maxRounds: 1,
      participantBotIds: ["bot-be", "bot-fe"],
      participantNames: ["hub后端", "hub前端"],
      respondedBotIds: ["bot-be"],
      status: "open",
      createdAt: "2026-12-26T02:25:00.000Z",
      updatedAt: "2026-12-26T02:25:10.000Z",
      deadlineAt: "2026-12-26T02:26:30.000Z",
      ...overrides,
    });

    let currentTopic = sampleTopic();
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ method, url, body });

      if (url.startsWith("/api/workspaces/ws-hub/group/messages") && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-hub",
          latestSeq: 10,
          messages: [
            sampleGroupMessage(10, {
              kind: "discussion",
              mentionAll: true,
              topicId: currentTopic.id,
              round: currentTopic.round,
              text: "@全员 方案评审圆桌",
            }),
          ],
          members: [sampleMember("bot-l1", "项目架构师", 0)],
          activeTopics: [currentTopic],
        });
      }

      if (url === "/api/workspaces/ws-hub/group/messages" && method === "POST") {
        return envelopeOk(
          {
            message: sampleGroupMessage(10, {
              kind: "discussion",
              mentionAll: true,
              topicId: "topic-1",
              round: 1,
              text: "@全员 方案评审圆桌",
            }),
            latestSeq: 10,
            wokenBotIds: ["bot-be", "bot-fe"],
            wakeSkipped: [],
            topic: currentTopic,
          },
          201,
        );
      }

      if (url === "/api/workspaces/ws-hub/group/topics/topic-1/summarize" && method === "POST") {
        currentTopic = sampleTopic({ status: "summarizing", respondedBotIds: ["bot-be", "bot-fe"] });
        return envelopeOk({ topic: currentTopic, triggered: true });
      }

      if (url === "/api/workspaces/ws-hub/group/topics/topic-no-mod/summarize" && method === "POST") {
        return envelopeError(400, "NO_MODERATOR_AVAILABLE", "当前项目没有可用的 L1 主持人");
      }

      if (url === "/api/workspaces/ws-hub/group/topics/topic-1/close" && method === "POST") {
        currentTopic = sampleTopic({
          status: "closed",
          closedAt: "2026-12-26T02:26:00.000Z",
        });
        return envelopeOk({ topic: currentTopic });
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const store = useDesktopStore.getState();
    useDesktopStore.setState({ activeWorkspaceId: "ws-hub", activeView: "group" });

    // 1. Posting a discussion message hydrates activeTopics immediately
    const posted = await store.postGroupMessage("ws-hub", {
      text: "@全员 方案评审圆桌",
      kind: "discussion",
      maxRounds: 1,
    });
    expect(posted.topic?.id).toBe("topic-1");
    expect(useDesktopStore.getState().activeTopics).toHaveLength(1);
    expect(useDesktopStore.getState().activeTopics[0]?.status).toBe("open");

    // 2. Manual summarize transitions open -> summarizing via store action
    const sumRes = await useDesktopStore.getState().summarizeGroupTopic("ws-hub", "topic-1");
    expect(sumRes.triggered).toBe(true);
    expect(sumRes.topic.status).toBe("summarizing");
    expect(useDesktopStore.getState().activeTopics[0]?.status).toBe("summarizing");

    // 3. Direct REST error handling when no moderator is available
    await expect(apiSummarizeGroupTopic("ws-hub", "topic-no-mod")).rejects.toMatchObject({
      code: "NO_MODERATOR_AVAILABLE",
      status: 400,
    });

    // 4. SSE group_topic_updated patches topic status/round immediately & ignores other workspaces
    useDesktopStore.getState().handleGlobalEvent("ws-hub", {
      type: "group_topic_updated",
      ts: "2026-12-26T02:25:30.000Z",
      workspaceId: "ws-other",
      topicId: "topic-1",
      status: "closed",
      round: 2,
    });
    expect(useDesktopStore.getState().activeTopics[0]?.status).toBe("summarizing");

    useDesktopStore.getState().handleGlobalEvent("ws-hub", {
      type: "group_topic_updated",
      ts: "2026-12-26T02:25:35.000Z",
      workspaceId: "ws-hub",
      topicId: "topic-1",
      status: "open",
      round: 2,
    });
    expect(useDesktopStore.getState().activeTopics[0]?.round).toBe(2);

    // 5. Manual close transitions topic -> closed via store action & REST endpoint
    const closeRes = await useDesktopStore.getState().closeGroupTopic("ws-hub", "topic-1");
    expect(closeRes.topic.status).toBe("closed");
    expect(useDesktopStore.getState().activeTopics[0]?.status).toBe("closed");

    // Direct REST close call check
    const directClose = await apiCloseGroupTopic("ws-hub", "topic-1");
    expect(directClose.topic.status).toBe("closed");

    // Verify exact REST paths
    expect(
      requests.some(
        (r) => r.method === "POST" && r.url === "/api/workspaces/ws-hub/group/topics/topic-1/summarize",
      ),
    ).toBe(true);
    expect(
      requests.some(
        (r) => r.method === "POST" && r.url === "/api/workspaces/ws-hub/group/topics/topic-1/close",
      ),
    ).toBe(true);
  });

  test("7) HUB-45 — apiFetchGroupChannels & channelId query/body passthrough across group REST APIs", async () => {
    const seen: Array<{ method: string; url: string; body?: unknown }> = [];
    const channels: GroupChannelSummary[] = [
      {
        id: GLOBAL_GROUP_CHANNEL_ID,
        scope: "global",
        name: "项目大群",
        description: "项目公共频道",
        memberCount: 4,
        latestSeq: 5,
        activeTopicCount: 0,
      },
      {
        id: "dept:bot-l1",
        scope: "department",
        name: "项目架构师 · 部门群",
        description: "研发部门群",
        leaderBotId: "bot-l1",
        leaderName: "项目架构师",
        memberCount: 2,
        latestSeq: 3,
        activeTopicCount: 1,
      },
    ];
    const deptTopic: GroupDiscussionTopic = {
      id: "topic-dept-1",
      workspaceId: "ws-hub",
      channelId: "dept:bot-l1",
      title: "部门排期评审",
      openingMessageId: "grp-dept-3",
      openingSeq: 3,
      initiatorType: "human",
      initiatorId: "human",
      initiatorName: "老板",
      moderatorBotId: "bot-l1",
      moderatorBotName: "项目架构师",
      round: 1,
      maxRounds: 1,
      participantBotIds: ["bot-fe"],
      participantNames: ["hub前端"],
      respondedBotIds: [],
      status: "open",
      createdAt: "2026-12-26T14:50:00.000Z",
      updatedAt: "2026-12-26T14:50:00.000Z",
      deadlineAt: "2026-12-26T14:51:30.000Z",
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
      seen.push({ method, url, body });

      if (url === "/api/workspaces/ws-hub/group/channels" && method === "GET") {
        return envelopeOk({ workspaceId: "ws-hub", channels });
      }
      if (
        url === "/api/workspaces/ws-hub/group/messages?channelId=dept%3Abot-l1&sinceSeq=2&limit=20" &&
        method === "GET"
      ) {
        return envelopeOk({
          workspaceId: "ws-hub",
          channelId: "dept:bot-l1",
          channelName: "项目架构师 · 部门群",
          channelScope: "department",
          leaderBotId: "bot-l1",
          channels,
          latestSeq: 3,
          messages: [sampleGroupMessage(3, { channelId: "dept:bot-l1", text: "部门同步" })],
          members: [sampleMember("bot-l1", "项目架构师", 0)],
          activeTopics: [deptTopic],
        });
      }
      if (url === "/api/workspaces/ws-hub/group/messages" && method === "POST") {
        return envelopeOk(
          {
            channelId: "dept:bot-l1",
            channelName: "项目架构师 · 部门群",
            message: sampleGroupMessage(4, { channelId: "dept:bot-l1", text: "仅部门可见" }),
            latestSeq: 4,
            wokenBotIds: ["bot-fe"],
            wakeSkipped: [],
          },
          201,
        );
      }
      if (url === "/api/workspaces/ws-hub/group/topics/topic-dept-1/summarize" && method === "POST") {
        return envelopeOk({ topic: { ...deptTopic, status: "summarizing" }, triggered: true });
      }
      if (url === "/api/workspaces/ws-hub/group/topics/topic-dept-1/close" && method === "POST") {
        return envelopeOk({ topic: { ...deptTopic, status: "closed" } });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const chRes = await apiFetchGroupChannels("ws-hub");
    expect(chRes.channels).toHaveLength(2);
    expect(chRes.channels[1]?.id).toBe("dept:bot-l1");

    const listRes = await apiFetchGroupMessages("ws-hub", {
      channelId: "dept:bot-l1",
      sinceSeq: 2,
      limit: 20,
    });
    expect(listRes.channelId).toBe("dept:bot-l1");
    expect(listRes.channels).toHaveLength(2);

    const postRes = await apiPostGroupMessage("ws-hub", {
      channelId: "dept:bot-l1",
      text: "仅部门可见",
      kind: "update",
    });
    expect(postRes.channelId).toBe("dept:bot-l1");

    const sumRes = await apiSummarizeGroupTopic("ws-hub", "topic-dept-1", "dept:bot-l1");
    expect(sumRes.topic.status).toBe("summarizing");

    const closeRes = await apiCloseGroupTopic("ws-hub", "topic-dept-1", "dept:bot-l1");
    expect(closeRes.topic.status).toBe("closed");

    expect(seen).toEqual([
      { method: "GET", url: "/api/workspaces/ws-hub/group/channels", body: undefined },
      {
        method: "GET",
        url: "/api/workspaces/ws-hub/group/messages?channelId=dept%3Abot-l1&sinceSeq=2&limit=20",
        body: undefined,
      },
      {
        method: "POST",
        url: "/api/workspaces/ws-hub/group/messages",
        body: { channelId: "dept:bot-l1", text: "仅部门可见", kind: "update" },
      },
      {
        method: "POST",
        url: "/api/workspaces/ws-hub/group/topics/topic-dept-1/summarize",
        body: { channelId: "dept:bot-l1" },
      },
      {
        method: "POST",
        url: "/api/workspaces/ws-hub/group/topics/topic-dept-1/close",
        body: { channelId: "dept:bot-l1" },
      },
    ]);
  });

  test("8) HUB-45 — Per-channel unread counts, channel switch clearing, cross-channel WS isolation, race guard & workspace reset", async () => {
    let resolveSlowGlobal: ((res: Response) => void) | null = null;
    let holdNextGlobal = false;

    const channels: GroupChannelSummary[] = [
      {
        id: GLOBAL_GROUP_CHANNEL_ID,
        scope: "global",
        name: "项目大群",
        description: "项目大群",
        memberCount: 4,
        latestSeq: 1,
        activeTopicCount: 1,
      },
      {
        id: "dept:bot-l1",
        scope: "department",
        name: "架构部 · 部门群",
        description: "架构部",
        leaderBotId: "bot-l1",
        leaderName: "架构师",
        memberCount: 2,
        latestSeq: 2,
        activeTopicCount: 0,
      },
      {
        id: "dept:bot-l2",
        scope: "department",
        name: "增长部 · 部门群",
        description: "增长部",
        leaderBotId: "bot-l2",
        leaderName: "增长负责人",
        memberCount: 2,
        latestSeq: 1,
        activeTopicCount: 0,
      },
    ];

    const globalTopic: GroupDiscussionTopic = {
      id: "topic-global-1",
      workspaceId: "ws-hub",
      channelId: GLOBAL_GROUP_CHANNEL_ID,
      title: "大群圆桌",
      openingMessageId: "grp-g-1",
      openingSeq: 1,
      initiatorType: "human",
      initiatorId: "human",
      initiatorName: "老板",
      moderatorBotId: "bot-l1",
      round: 1,
      maxRounds: 1,
      participantBotIds: ["bot-l1", "bot-l2"],
      participantNames: ["架构师", "增长负责人"],
      respondedBotIds: [],
      status: "open",
      createdAt: "2026-12-26T14:50:00.000Z",
      updatedAt: "2026-12-26T14:50:00.000Z",
      deadlineAt: "2026-12-26T14:51:30.000Z",
    };

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes("/group/messages")) {
        const parsed = new URL(url, "http://localhost");
        const ch = parsed.searchParams.get("channelId") ?? GLOBAL_GROUP_CHANNEL_ID;
        if (ch === GLOBAL_GROUP_CHANNEL_ID && holdNextGlobal) {
          holdNextGlobal = false;
          return await new Promise<Response>((resolve) => {
            resolveSlowGlobal = resolve;
          });
        }
        if (ch === "dept:bot-l1") {
          return envelopeOk({
            workspaceId: "ws-hub",
            channelId: "dept:bot-l1",
            channels,
            latestSeq: 2,
            messages: [sampleGroupMessage(2, { channelId: "dept:bot-l1", text: "架构部消息 #2" })],
            members: [sampleMember("bot-l1", "架构师", 0)],
            activeTopics: [],
          });
        }
        return envelopeOk({
          workspaceId: "ws-hub",
          channelId: GLOBAL_GROUP_CHANNEL_ID,
          channels,
          latestSeq: 1,
          messages: [sampleGroupMessage(1, { channelId: GLOBAL_GROUP_CHANNEL_ID, text: "大群消息 #1" })],
          members: [sampleMember("bot-l1", "架构师", 0), sampleMember("bot-l2", "增长负责人", 0)],
          activeTopics: [globalTopic],
        });
      }
      // Minimal overview stubs for workspace switch check
      if (url.startsWith("/api/actions")) {
        return envelopeOk({
          workspaceId: "ws-next",
          items: [],
          total: 0,
          counts: { all: 0, unread: 0, decision: 0, review: 0, notice: 0, archived: 0, starred: 0, snoozed: 0 },
        });
      }
      if (url.startsWith("/api/todos")) {
        return envelopeOk({
          date: "2026-12-26",
          today: [],
          overdue: [],
          starred: [],
          upcoming: [],
          completed: [],
          counts: { open: 0, overdue: 0, completedToday: 0, total: 0 },
        });
      }
      if (url.startsWith("/api/timers")) return envelopeOk({ timers: [] });
      if (url.includes("/tables")) return envelopeOk({ workspaceId: "ws-next", tables: [] });
      if (url.includes("/announcements")) return envelopeOk({ workspaceId: "ws-next", announcements: [] });
      if (url.includes("/settings/quiet-hours")) {
        return envelopeOk({
          quietHours: { enabled: false, start: "23:00", end: "08:00", timezone: "Asia/Shanghai" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    useDesktopStore.setState({
      activeWorkspaceId: "ws-hub",
      activeView: "chat",
      activeGroupChannelId: GLOBAL_GROUP_CHANNEL_ID,
      activeTopics: [globalTopic],
    });

    // 1. Events across global + 2 department channels accumulate independently while outside group view
    useDesktopStore.getState().handleGlobalEvent("ws-hub", {
      type: "group_message_created",
      ts: "2026-12-26T14:51:00.000Z",
      workspaceId: "ws-hub",
      channelId: GLOBAL_GROUP_CHANNEL_ID,
      messageId: "m-g-1",
      seq: 1,
      senderName: "架构师",
      mentions: [],
    });
    useDesktopStore.getState().handleGlobalEvent("ws-hub", {
      type: "group_message_created",
      ts: "2026-12-26T14:51:01.000Z",
      workspaceId: "ws-hub",
      channelId: "dept:bot-l1",
      messageId: "m-d1-1",
      seq: 1,
      senderName: "hub前端",
      mentions: [],
    });
    useDesktopStore.getState().handleGlobalEvent("ws-hub", {
      type: "group_message_created",
      ts: "2026-12-26T14:51:02.000Z",
      workspaceId: "ws-hub",
      channelId: "dept:bot-l1",
      messageId: "m-d1-2",
      seq: 2,
      senderName: "hub后端",
      mentions: [],
    });
    useDesktopStore.getState().handleGlobalEvent("ws-hub", {
      type: "group_message_created",
      ts: "2026-12-26T14:51:03.000Z",
      workspaceId: "ws-hub",
      channelId: "dept:bot-l2",
      messageId: "m-d2-1",
      seq: 1,
      senderName: "增长负责人",
      mentions: [],
    });

    expect(useDesktopStore.getState().groupUnreadByChannel).toEqual({
      global: 1,
      "dept:bot-l1": 2,
      "dept:bot-l2": 1,
    });
    expect(useDesktopStore.getState().groupUnreadCount).toBe(4);
    expect(useDesktopStore.getState().counts.groupUnreadCount).toBe(4);

    // 2. Entering group view clears ONLY the active channel ("global"), keeping department unreads
    useDesktopStore.getState().setActiveView("group");
    await new Promise((r) => setTimeout(r, 15));
    expect(useDesktopStore.getState().groupUnreadByChannel).toEqual({
      "dept:bot-l1": 2,
      "dept:bot-l2": 1,
    });
    expect(useDesktopStore.getState().counts.groupUnreadCount).toBe(3);

    // 3. While viewing "global", incoming message in "dept:bot-l1" increments dept badge only & preserves global messages
    useDesktopStore.getState().handleGlobalEvent("ws-hub", {
      type: "group_message_created",
      ts: "2026-12-26T14:51:10.000Z",
      workspaceId: "ws-hub",
      channelId: "dept:bot-l1",
      messageId: "m-d1-3",
      seq: 3,
      senderName: "hub前端",
      mentions: [],
    });
    expect(useDesktopStore.getState().groupUnreadByChannel["dept:bot-l1"]).toBe(3);
    expect(useDesktopStore.getState().counts.groupUnreadCount).toBe(4);
    expect(useDesktopStore.getState().groupMessages[0]?.text).toBe("大群消息 #1");

    // 4. Cross-channel group_topic_updated must NOT overwrite activeTopics of "global"
    useDesktopStore.getState().handleGlobalEvent("ws-hub", {
      type: "group_topic_updated",
      ts: "2026-12-26T14:51:15.000Z",
      workspaceId: "ws-hub",
      channelId: "dept:bot-l1",
      topicId: "topic-global-1",
      status: "closed",
      round: 9,
    });
    expect(useDesktopStore.getState().activeTopics[0]?.status).toBe("open");
    expect(useDesktopStore.getState().activeTopics[0]?.round).toBe(1);

    // 5. Fast channel switch race guard: slow "global" refresh must NOT clobber "dept:bot-l1"
    holdNextGlobal = true;
    const slowGlobalRefresh = useDesktopStore
      .getState()
      .refreshGroupMessages("ws-hub", GLOBAL_GROUP_CHANNEL_ID);
    await useDesktopStore.getState().setActiveGroupChannel("ws-hub", "dept:bot-l1");

    expect(useDesktopStore.getState().activeGroupChannelId).toBe("dept:bot-l1");
    expect(useDesktopStore.getState().groupUnreadByChannel).toEqual({ "dept:bot-l2": 1 });
    expect(useDesktopStore.getState().counts.groupUnreadCount).toBe(1);
    expect(useDesktopStore.getState().groupMessages[0]?.text).toBe("架构部消息 #2");

    resolveSlowGlobal!(
      envelopeOk({
        workspaceId: "ws-hub",
        channelId: GLOBAL_GROUP_CHANNEL_ID,
        channels,
        latestSeq: 99,
        messages: [sampleGroupMessage(99, { text: "迟到的大群旧响应" })],
        members: [],
      }),
    );
    await slowGlobalRefresh;
    expect(useDesktopStore.getState().activeGroupChannelId).toBe("dept:bot-l1");
    expect(useDesktopStore.getState().groupMessages[0]?.text).toBe("架构部消息 #2");

    // 6. Workspace switch resets activeGroupChannelId to "global" and clears per-channel unreads
    await useDesktopStore.getState().refreshWorkspaceOverview("ws-next");
    expect(useDesktopStore.getState().activeGroupChannelId).toBe(GLOBAL_GROUP_CHANNEL_ID);
    expect(useDesktopStore.getState().groupUnreadByChannel).toEqual({});
    expect(useDesktopStore.getState().groupUnreadCount).toBe(0);
    expect(useDesktopStore.getState().counts.groupUnreadCount).toBe(0);
  });

  test("9) HUB-45 — Fallback channel derivation, department @ candidate isolation & tablist SSR render", () => {
    const mkBot = (
      id: string,
      name: string,
      tier: BotConfig["tier"],
      reportsTo?: string,
    ): BotConfig => ({
      id,
      name,
      description: "",
      tier,
      reportsTo,
      framework: "antigravity",
      frameworkConfig: {},
      avatarSeed: 10,
      avatarShape: "circle",
      status: "running",
      channels: [],
      projects: [],
      messages: [],
    });

    const bots: BotConfig[] = [
      mkBot("l1-eng", "项目架构师", "leader"),
      mkBot("l2-fe", "前端组长", "lead", "l1-eng"),
      mkBot("l3-fe", "hub前端", "worker", "l2-fe"),
      mkBot("l1-ops", "运维负责人", "leader"),
      mkBot("l3-ops", "运维专员", "worker", "l1-ops"),
      mkBot("l3-free", "未分配员工", "worker"),
    ];

    expect(resolveBotDepartmentLeaderId(bots, "l3-fe")).toBe("l1-eng");
    expect(resolveBotDepartmentLeaderId(bots, "l3-ops")).toBe("l1-ops");
    expect(resolveBotDepartmentLeaderId(bots, "l3-free")).toBeNull();

    const fallbackChannels = deriveGroupChannels([], bots, 7);
    expect(fallbackChannels.map((c) => ({ id: c.id, count: c.memberCount }))).toEqual([
      { id: "global", count: 6 },
      { id: "dept:l1-eng", count: 3 },
      { id: "dept:l1-ops", count: 2 },
    ]);

    const engDeptChannel = fallbackChannels[1]!;
    const scopedEngBots = getChannelScopedBots(engDeptChannel, bots, []);
    expect(scopedEngBots.map((b) => b.id)).toEqual(["l1-eng", "l2-fe", "l3-fe"]);
    expect(scopedEngBots.some((b) => b.id === "l3-ops" || b.id === "l3-free")).toBe(false);

    // SSR smoke check for two-tier channel switcher bar + unread badge
    useDesktopStore.setState({
      activeWorkspaceId: "ws-hub",
      activeView: "group",
      activeGroupChannelId: GLOBAL_GROUP_CHANNEL_ID,
      groupChannels: fallbackChannels,
      groupUnreadByChannel: { "dept:l1-eng": 3 },
      groupUnreadCount: 3,
    });
    const html = renderToStaticMarkup(
      createElement(ProjectGroupView, {
        workspaceId: "ws-hub",
        workspaceName: "默认项目",
        bots,
      }),
    );
    expect(html).toContain('role="tablist"');
    expect(html).toContain("项目大群");
    expect(html).toContain("项目架构师 部门群");
    expect(html).toContain("运维负责人 部门群");
    expect(html).toContain(">3<");
  });
});
