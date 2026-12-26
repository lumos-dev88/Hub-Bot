import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { callToolForBot } from "../mcp/tool-groups.js";
import { handleWorkspaceRoutes } from "../routes/workspaces.js";
import {
  GLOBAL_GROUP_CHANNEL_ID,
  WorkspaceGroupChatStore,
  assertValidGroupChannelId,
  makeDepartmentChannelId,
} from "./group-chat.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { BotRecord, HubGlobalEvent } from "./types.js";

const tempDirs: string[] = [];
const activeManagers: BotRuntimeManager[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (activeManagers.length > 0) {
    await activeManagers.pop()!.stopAll().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe("HUB-45 — Two-Tier Group Channels (# 项目大群 + L1 # 部门群)", () => {
  it("preserves legacy global path with channelId backfill, isolates dept__<id> storage on disk, validates channelId, and purges group-channels/", () => {
    const hubDir = makeTempDir("hub45-store-");
    const groupStore = new WorkspaceGroupChatStore({ hubDir });
    const wsId = "ws-default";

    // Reject path traversal & malformed channel IDs
    expect(assertValidGroupChannelId(undefined)).toBe(GLOBAL_GROUP_CHANNEL_ID);
    expect(assertValidGroupChannelId("global")).toBe(GLOBAL_GROUP_CHANNEL_ID);
    expect(assertValidGroupChannelId("dept:bot-leader-1")).toBe("dept:bot-leader-1");
    expect(() => assertValidGroupChannelId("../escape")).toThrow();
    expect(() => assertValidGroupChannelId("dept:foo/bar")).toThrow();
    expect(() => assertValidGroupChannelId("dept:foo:bar")).toThrow();
    expect(() => assertValidGroupChannelId("random-channel")).toThrow();

    // Seed a legacy JSONL message WITHOUT channelId at legacy path
    const globalFile = groupStore.messagesFilePath(wsId, "global");
    fs.mkdirSync(path.dirname(globalFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      globalFile,
      `${JSON.stringify({
        id: "grp-legacy-1",
        seq: 1,
        workspaceId: wsId,
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        kind: "notice",
        text: "历史大群消息",
        mentions: [],
        mentionNames: [],
        hopCount: 1,
        ts: "2026-12-26T00:00:00.000Z",
      })}\n`,
      "utf-8",
    );

    const listedGlobal = groupStore.listMessages(wsId);
    expect(listedGlobal.channelId).toBe("global");
    expect(listedGlobal.messages).toHaveLength(1);
    expect(listedGlobal.messages[0]?.channelId).toBe("global");
    expect(listedGlobal.messages[0]?.text).toBe("历史大群消息");

    // Department channel writes to `<ws>/group-channels/dept__<leaderId>/` with NO colons
    const deptCh = makeDepartmentChannelId("bot-l1-dev");
    const deptMsgPath = groupStore.messagesFilePath(wsId, deptCh);
    expect(deptMsgPath).toContain(path.join("group-channels", "dept__bot-l1-dev", "group-messages.jsonl"));
    expect(path.basename(path.dirname(deptMsgPath))).not.toContain(":");

    const mDept = groupStore.appendMessage(wsId, {
      channelId: deptCh,
      senderType: "human",
      senderId: "human",
      senderName: "老板",
      text: "研发部门内部消息",
    });
    expect(mDept.seq).toBe(1); // independent monotonic seq
    expect(mDept.channelId).toBe(deptCh);
    expect(groupStore.getLatestSeq(wsId, "global")).toBe(1);
    expect(groupStore.getLatestSeq(wsId, deptCh)).toBe(1);
    expect(groupStore.listExistingChannelIds(wsId).sort()).toEqual([deptCh, "global"].sort());

    // purgeWorkspace removes both global files and group-channels/
    groupStore.purgeWorkspace(wsId);
    expect(fs.existsSync(globalFile)).toBe(false);
    expect(fs.existsSync(deptMsgPath)).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(globalFile), "group-channels"))).toBe(false);
  });

  it("enforces dual-L1 global @all anti-avalanche (peer L1 only), single-L1 compat fallback, dept write 403 ACL, dept-scoped @mentions, my_dept alias & activeTurn channelId backfill", async () => {
    const hubDir = makeTempDir("hub45-acl-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "多部门研发项目" });

    // Dept A: leaderDev -> leadBackend -> workerApi
    const leaderDev = store.createBot({
      workspaceId: ws.id,
      name: "研发架构师",
      tier: "leader",
      framework: "custom",
      enabled: true,
    });
    const leadBackend = store.createBot({
      workspaceId: ws.id,
      name: "后端主管",
      tier: "lead",
      reportsTo: leaderDev.id,
      framework: "custom",
      enabled: true,
    });
    const workerApi = store.createBot({
      workspaceId: ws.id,
      name: "接口开发",
      tier: "worker",
      reportsTo: leadBackend.id,
      framework: "custom",
      enabled: true,
    });

    // Dept B: leaderQa -> workerQa
    const leaderQa = store.createBot({
      workspaceId: ws.id,
      name: "测试总监",
      tier: "leader",
      framework: "custom",
      enabled: true,
    });
    const workerQa = store.createBot({
      workspaceId: ws.id,
      name: "测试工程师",
      tier: "worker",
      reportsTo: leaderQa.id,
      framework: "custom",
      enabled: true,
    });

    // Orphan worker (no department)
    const orphan = store.createBot({
      workspaceId: ws.id,
      name: "游离员工",
      tier: "worker",
      framework: "custom",
      enabled: true,
    });

    const promptsByBot = new Map<string, string[]>();
    let autoReplyWorkerApiOnDeptWake = false;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: (bot: BotRecord) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (req) => {
          const list = promptsByBot.get(bot.id) ?? [];
          list.push(req.text);
          promptsByBot.set(bot.id, list);

          // Test activeTurn.groupChannelId auto-backfill:
          // When workerApi wakes up from dept channel and replies WITHOUT channelId, it must land in dept channel!
          if (bot.id === workerApi.id && autoReplyWorkerApiOnDeptWake && req.text.includes("请接口开发回复")) {
            autoReplyWorkerApiOnDeptWake = false;
            await callToolForBot(
              {
                botId: workerApi.id,
                manager,
                restartHandler: () => ({ accepted: false, message: "noop" }),
                isHubLocked: () => false,
              },
              "post_group_message",
              { text: "收到，我已在原部门群自动回填回复！" },
            );
          }

          return { finalText: "ok", stopReason: "end_turn" };
        },
      }),
    });
    activeManagers.push(manager);

    const mkCtx = (botId: string) => ({
      botId,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
      isHubLocked: () => false,
    });

    const devDeptCh = makeDepartmentChannelId(leaderDev.id);
    const qaDeptCh = makeDepartmentChannelId(leaderQa.id);

    // 1. Multi-L1 global `@全员` by L1 -> ONLY wakes peer enabled L1 (`leaderQa`), NEVER L2/L3!
    const globalAllByL1 = manager.postWorkspaceGroupMessage({
      workspaceId: ws.id,
      channelId: "global",
      senderType: "bot",
      senderId: leaderDev.id,
      text: "@全员 请各位部门 L1 同步本周里程碑",
    });
    expect(globalAllByL1.wokenBotIds).toEqual([leaderQa.id]);
    expect(globalAllByL1.message.mentions).toEqual([leaderQa.id]);

    // Explicit `@测试工程师` in global by L1 still resolves & wakes that specific bot
    const globalExplicit = manager.postWorkspaceGroupMessage({
      workspaceId: ws.id,
      channelId: "global",
      senderType: "bot",
      senderId: leaderDev.id,
      text: "@测试工程师 请帮忙核对一条线上日志",
    });
    expect(globalExplicit.wokenBotIds).toEqual([workerQa.id]);

    // L0 human `@全员` in global wakes ALL enabled bots
    const globalAllByHuman = manager.postWorkspaceGroupMessage({
      workspaceId: ws.id,
      channelId: "global",
      senderType: "human",
      senderId: "human",
      text: "@全员 老板发布全员公告",
    });
    expect(globalAllByHuman.wokenBotIds.sort()).toEqual(
      [leaderDev.id, leadBackend.id, workerApi.id, leaderQa.id, workerQa.id, orphan.id].sort(),
    );

    // 2. Department channel write ACL & cross-dept read-only
    const crossPost = await callToolForBot(mkCtx(leaderQa.id), "post_group_message", {
      channelId: devDeptCh,
      text: "跨部门越权发言",
    });
    expect(crossPost?.isError).toBe(true);
    expect(crossPost?.content[0]?.text).toContain("403 FORBIDDEN");

    const crossWorkerPost = await callToolForBot(mkCtx(workerQa.id), "post_group_message", {
      channelId: devDeptCh,
      text: "跨部门员工越权发言",
    });
    expect(crossWorkerPost?.isError).toBe(true);
    expect(crossWorkerPost?.content[0]?.text).toContain("403 FORBIDDEN");

    // Cross-dept read IS allowed and returns `channels` summary list
    const crossRead = await callToolForBot(mkCtx(leaderQa.id), "read_group_messages", {
      channelId: devDeptCh,
    });
    expect(crossRead?.isError).toBeUndefined();
    const crossReadJson = JSON.parse(crossRead!.content[0]!.text ?? "{}") as {
      channelId: string;
      channelName: string;
      channels: Array<{ id: string }>;
    };
    expect(crossReadJson.channelId).toBe(devDeptCh);
    expect(crossReadJson.channelName).toBe("研发架构师 · 部门群");
    expect(crossReadJson.channels.map((c) => c.id)).toEqual(["global", devDeptCh, qaDeptCh]);

    // 3. `my_dept` alias works for L3 (multi-hop L3->L2->L1) and rejects orphan with 400
    const myDeptPost = await callToolForBot(mkCtx(workerApi.id), "post_group_message", {
      channelId: "my_dept",
      text: "通过 my_dept 别名汇报后端接口进度",
    });
    expect(myDeptPost?.isError).toBeUndefined();
    const myDeptData = JSON.parse(myDeptPost!.content[0]!.text ?? "{}") as { channelId: string };
    expect(myDeptData.channelId).toBe(devDeptCh);

    const orphanMyDept = await callToolForBot(mkCtx(orphan.id), "post_group_message", {
      channelId: "my_dept",
      text: "孤立员工尝试发部门群",
    });
    expect(orphanMyDept?.isError).toBe(true);
    expect(orphanMyDept?.content[0]?.text).toContain("400 VALIDATION_ERROR");

    // 4. Department `@全员` wakes ONLY department members; cross-dept `@测试工程师` is NOT resolved
    const deptAll = manager.postWorkspaceGroupMessage({
      workspaceId: ws.id,
      channelId: devDeptCh,
      senderType: "bot",
      senderId: leaderDev.id,
      text: "@全员 研发部晨会同步",
    });
    expect(deptAll.wokenBotIds.sort()).toEqual([leadBackend.id, workerApi.id].sort());

    const deptCrossMention = manager.postWorkspaceGroupMessage({
      workspaceId: ws.id,
      channelId: devDeptCh,
      senderType: "bot",
      senderId: leaderDev.id,
      text: "@测试工程师 跨部门点名不应唤醒",
    });
    expect(deptCrossMention.wokenBotIds).toEqual([]);
    expect(deptCrossMention.message.mentions).toEqual([]);

    // 5. Active group wake turn auto-backfills `channelId` so omitting `channelId` replies into same dept channel
    autoReplyWorkerApiOnDeptWake = true;
    const globalSeqBefore = manager.groupChat.getLatestSeq(ws.id, "global");
    manager.postWorkspaceGroupMessage({
      workspaceId: ws.id,
      channelId: devDeptCh,
      senderType: "bot",
      senderId: leaderDev.id,
      text: "@接口开发 请接口开发回复一下部门进度",
    });
    await waitFor(() =>
      manager.groupChat
        .listMessages(ws.id, { channelId: devDeptCh })
        .messages.some((m) => m.text.includes("我已在原部门群自动回填回复")),
    );
    // Must NOT have leaked into global channel!
    expect(manager.groupChat.getLatestSeq(ws.id, "global")).toBe(globalSeqBefore);

    // 6. Single-L1 workspace backward compatibility: `@全员` by sole enabled L1 still wakes workspace workers
    const wsSingle = store.createWorkspace({ name: "单L1项目" });
    const soleL1 = store.createBot({
      workspaceId: wsSingle.id,
      name: "唯一L1",
      tier: "leader",
      framework: "custom",
      enabled: true,
    });
    const soleW1 = store.createBot({
      workspaceId: wsSingle.id,
      name: "独狼员工1",
      tier: "worker",
      reportsTo: soleL1.id,
      framework: "custom",
      enabled: true,
    });
    const soleW2 = store.createBot({
      workspaceId: wsSingle.id,
      name: "独狼员工2",
      tier: "worker",
      reportsTo: soleL1.id,
      framework: "custom",
      enabled: true,
    });
    const singleAll = manager.postWorkspaceGroupMessage({
      workspaceId: wsSingle.id,
      channelId: "global",
      senderType: "bot",
      senderId: soleL1.id,
      text: "@全员 单 L1 兼容广播",
    });
    expect(singleAll.wokenBotIds.sort()).toEqual([soleW1.id, soleW2.id].sort());
  });

  it("injects ONLY global + own department unread messages into normal turns (zero cross-dept leak) and advances cursors independently", async () => {
    const hubDir = makeTempDir("hub45-unread-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "未读隔离项目" });

    const leaderA = store.createBot({ workspaceId: ws.id, name: "A总监", tier: "leader", framework: "custom", enabled: true });
    const workerA = store.createBot({ workspaceId: ws.id, name: "A员工", tier: "worker", reportsTo: leaderA.id, framework: "custom", enabled: true });
    const leaderB = store.createBot({ workspaceId: ws.id, name: "B总监", tier: "leader", framework: "custom", enabled: true });

    const receivedPrompts: string[] = [];
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: "sid-u" }),
        sendPrompt: async (req) => {
          receivedPrompts.push(req.text);
          return { finalText: "done", stopReason: "end_turn" };
        },
      }),
    });
    activeManagers.push(manager);

    const chA = makeDepartmentChannelId(leaderA.id);
    const chB = makeDepartmentChannelId(leaderB.id);

    // Post unmentioned messages to global, deptA, and deptB
    manager.postWorkspaceGroupMessage({
      workspaceId: ws.id,
      channelId: "global",
      senderType: "human",
      senderId: "human",
      text: "GLOBAL_MSG_VISIBLE",
    });
    manager.postWorkspaceGroupMessage({
      workspaceId: ws.id,
      channelId: chA,
      senderType: "bot",
      senderId: leaderA.id,
      text: "DEPT_A_SECRET_FOR_A",
    });
    manager.postWorkspaceGroupMessage({
      workspaceId: ws.id,
      channelId: chB,
      senderType: "bot",
      senderId: leaderB.id,
      text: "DEPT_B_PRIVATE_NEVER_LEAK",
    });

    // Normal dashboard turn for workerA
    await manager.dispatchPrompt(workerA.id, "开始今天的工作", "dashboard", "boss");

    expect(receivedPrompts).toHaveLength(1);
    const prompt = receivedPrompts[0]!;
    expect(prompt).toContain(`channel="global"`);
    expect(prompt).toContain("GLOBAL_MSG_VISIBLE");
    expect(prompt).toContain(`channel="${chA}"`);
    expect(prompt).toContain("DEPT_A_SECRET_FOR_A");
    expect(prompt).not.toContain("DEPT_B_PRIVATE_NEVER_LEAK");

    // Cursors advanced independently for global & chA, untouched for chB
    expect(manager.groupChat.getBotCursor(ws.id, workerA.id, "global")).toBe(1);
    expect(manager.groupChat.getBotCursor(ws.id, workerA.id, chA)).toBe(1);
    expect(manager.groupChat.getBotCursor(ws.id, workerA.id, chB)).toBe(0);
  });

  it("restores department roundtable deadline timers across restart and serves full REST /group/channels + ?channelId + WS events", async () => {
    const hubDir = makeTempDir("hub45-rest-roundtable-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "圆桌与REST项目" });

    const leaderDev = store.createBot({ workspaceId: ws.id, name: "研发L1", tier: "leader", framework: "custom", enabled: true });
    const workerDev = store.createBot({ workspaceId: ws.id, name: "研发L3", tier: "worker", reportsTo: leaderDev.id, framework: "custom", enabled: true });
    const leaderQa = store.createBot({ workspaceId: ws.id, name: "测试L1", tier: "leader", framework: "custom", enabled: true });

    const events: HubGlobalEvent[] = [];
    const manager1 = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      discussionGraceTimeoutMs: 60_000,
      crashRecoveryDelayMs: -1,
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: "sid-1" }),
        sendPrompt: async () => ({ finalText: "ok", stopReason: "end_turn" }),
      }),
    });
    activeManagers.push(manager1);
    manager1.subscribeGlobalEvents((ev) => events.push(ev));

    const devCh = makeDepartmentChannelId(leaderDev.id);
    const qaCh = makeDepartmentChannelId(leaderQa.id);

    // 1. GET /api/workspaces/:wsId/group/channels
    const chRes = await handleWorkspaceRoutes(
      new Request(`http://127.0.0.1/api/workspaces/${ws.id}/group/channels`),
      `/workspaces/${ws.id}/group/channels`,
      manager1,
      "req-ch",
    );
    expect(chRes?.status).toBe(200);
    const chJson = (await chRes!.json()) as {
      ok: boolean;
      data: { channels: Array<{ id: string; scope: string; memberCount: number }> };
    };
    expect(chJson.ok).toBe(true);
    expect(chJson.data.channels.map((c) => ({ id: c.id, scope: c.scope, memberCount: c.memberCount }))).toEqual([
      { id: "global", scope: "global", memberCount: 3 },
      { id: devCh, scope: "department", memberCount: 2 },
      { id: qaCh, scope: "department", memberCount: 1 },
    ]);

    // 2. POST /api/workspaces/:wsId/group/messages in devCh opens a department roundtable
    const postRes = await handleWorkspaceRoutes(
      new Request(`http://127.0.0.1/api/workspaces/${ws.id}/group/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channelId: devCh,
          kind: "discussion",
          text: "@全员 讨论研发部本周架构重构",
        }),
      }),
      `/workspaces/${ws.id}/group/messages`,
      manager1,
      "req-post-dept",
    );
    expect(postRes?.status).toBe(201);
    const postJson = (await postRes!.json()) as {
      data: {
        channelId: string;
        channelName: string;
        topic: { id: string; channelId: string; moderatorBotId: string; participantBotIds: string[] };
      };
    };
    expect(postJson.data.channelId).toBe(devCh);
    expect(postJson.data.topic.channelId).toBe(devCh);
    expect(postJson.data.topic.moderatorBotId).toBe(leaderDev.id);
    expect(postJson.data.topic.participantBotIds).toEqual([workerDev.id]);

    // WS events carry channelId
    expect(
      events.some((e) => e.type === "group_message_created" && e.channelId === devCh),
    ).toBe(true);
    expect(
      events.some((e) => e.type === "group_topic_updated" && e.channelId === devCh),
    ).toBe(true);

    // 3. GET /api/workspaces/:wsId/group/messages?channelId=devCh returns dept-only members
    const getDeptRes = await handleWorkspaceRoutes(
      new Request(`http://127.0.0.1/api/workspaces/${ws.id}/group/messages?channelId=${encodeURIComponent(devCh)}`),
      `/workspaces/${ws.id}/group/messages`,
      manager1,
      "req-get-dept",
    );
    expect(getDeptRes?.status).toBe(200);
    const getDeptJson = (await getDeptRes!.json()) as {
      data: {
        channelId: string;
        channelScope: string;
        leaderBotId: string;
        members: Array<{ botId: string }>;
        messages: Array<{ text: string }>;
      };
    };
    expect(getDeptJson.data.channelId).toBe(devCh);
    expect(getDeptJson.data.channelScope).toBe("department");
    expect(getDeptJson.data.leaderBotId).toBe(leaderDev.id);
    expect(getDeptJson.data.members.map((m) => m.botId).sort()).toEqual([leaderDev.id, workerDev.id].sort());
    expect(getDeptJson.data.messages).toHaveLength(1);

    // 4. POST /group/topics/:topicId/close WITHOUT channelId auto-locates topic across channels!
    const closeRes = await handleWorkspaceRoutes(
      new Request(`http://127.0.0.1/api/workspaces/${ws.id}/group/topics/${postJson.data.topic.id}/close`, {
        method: "POST",
      }),
      `/workspaces/${ws.id}/group/topics/${postJson.data.topic.id}/close`,
      manager1,
      "req-close-auto",
    );
    expect(closeRes?.status).toBe(200);
    expect(manager1.groupChat.getTopic(ws.id, postJson.data.topic.id, devCh)?.status).toBe("closed");

    // 5. Restart recovery of an expired open department roundtable timer
    const expiredTopic = manager1.groupChat.createTopic(ws.id, {
      channelId: devCh,
      openingText: "重启前未结束的部门圆桌",
      openingMessageId: "grp-pre-restart",
      openingSeq: 2,
      initiatorType: "human",
      initiatorId: "human",
      initiatorName: "老板",
      moderatorBotId: leaderDev.id,
      moderatorBotName: leaderDev.name,
      participantBotIds: [workerDev.id],
      participantNames: [workerDev.name],
      deadlineAt: new Date(Date.now() - 1_000).toISOString(),
    });
    await manager1.stopAll();

    const leaderSummaryPrompts: string[] = [];
    const store2 = new BotStore(hubDir);
    const manager2 = new BotRuntimeManager({
      store: store2,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-2-${bot.id}` }),
        sendPrompt: async (req) => {
          if (bot.id === leaderDev.id) leaderSummaryPrompts.push(req.text);
          return { finalText: "ok", stopReason: "end_turn" };
        },
      }),
    });
    activeManagers.push(manager2);

    const restored = manager2.restoreOpenDiscussionTimers();
    expect(restored.expiredTriggered).toBe(1);
    await waitFor(() => leaderSummaryPrompts.length > 0, 2_500);
    expect(leaderSummaryPrompts[0]).toContain("<project_group_discussion_summary");
    expect(leaderSummaryPrompts[0]).toContain(`channel="${devCh}"`);
    expect(leaderSummaryPrompts[0]).toContain(expiredTopic.id);
    expect(manager2.groupChat.getTopic(ws.id, expiredTopic.id, devCh)?.status).toBe("summarizing");
  });
});
