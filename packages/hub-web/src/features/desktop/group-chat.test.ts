import { afterEach, describe, expect, test } from "bun:test";
import {
  HubApiClientError,
  resetAuthEventState,
  setDashboardBearerToken,
} from "@/lib/auth-api";
import type { BotMessage } from "@/features/bots/catalog";
import { resolveMessageEvent } from "@/features/native-chat/messageClassification";
import {
  apiFetchGroupMessages,
  apiPostGroupMessage,
  applyGroupMentionSelection,
  detectGroupMentionTrigger,
  extractGroupMentionNames,
  tokenizeGroupMessageText,
  type GroupBotCursorStatus,
  type GroupMessageRecord,
} from "./api";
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
});
