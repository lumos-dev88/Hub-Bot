import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startHttpServer } from "../http-server.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { HubGlobalEvent } from "./types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("HUB-18 — Project Sync Group Runtime, Piggyback Sync, @Mention Wakeup, REST & MCP", () => {
  it("keeps unmentioned listeners muted, piggybacks incremental <project_group_sync> on next normal turn, and only advances cursor after sendPrompt succeeds", async () => {
    const hubDir = makeTempDir("hub-h18-piggyback-");
    const store = new BotStore(hubDir);
    const wsId = store.defaultWorkspaceId();
    const feBot = store.createBot({ name: "hub前端", framework: "custom", tier: "worker", enabled: true });
    const beBot = store.createBot({ name: "hub后端", framework: "custom", tier: "worker", enabled: true });

    let failOnceForFe = true;
    const promptsByBot = new Map<string, string[]>();

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          const list = promptsByBot.get(bot.id) ?? [];
          list.push(input.text);
          promptsByBot.set(bot.id, list);
          if (bot.id === feBot.id && failOnceForFe) {
            failOnceForFe = false;
            throw new Error("simulated upstream error");
          }
          return { finalText: `ok:${bot.name}`, stopReason: "end_turn" };
        },
      }),
    });

    try {
      // Unmentioned message: ZERO bots woken!
      const posted = manager.postWorkspaceGroupMessage({
        workspaceId: wsId,
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        kind: "decision",
        text: "拍板：HUB-18 采用发言/倾听游标增量同步",
        blackboardRefs: ["contract/hub-18-v1"],
      });
      expect(posted.latestSeq).toBe(1);
      expect(posted.wokenBotIds).toEqual([]);
      await new Promise((r) => setTimeout(r, 40));
      expect(promptsByBot.size).toBe(0);

      // Failed turn on feBot MUST NOT advance cursor
      await expect(
        manager.dispatchPrompt(feBot.id, "先看一下组件", "dashboard", "tester"),
      ).rejects.toThrow("simulated upstream error");
      expect(manager.groupChat.getBotCursor(wsId, feBot.id)).toBe(0);
      expect(promptsByBot.get(feBot.id)?.[0]).toContain("<project_group_sync");
      expect(promptsByBot.get(feBot.id)?.[0]).toContain("contract/hub-18-v1");

      // Next successful turn still receives seq=1 and advances cursor to 1
      await manager.dispatchPrompt(feBot.id, "重试刚才任务", "dashboard", "tester");
      expect(manager.groupChat.getBotCursor(wsId, feBot.id)).toBe(1);
      expect(promptsByBot.get(feBot.id)?.[1]).toContain("<project_group_sync");

      // Subsequent turn with no new group messages has ZERO redundant group sync tokens
      await manager.dispatchPrompt(feBot.id, "第三轮无新群消息", "dashboard", "tester");
      expect(promptsByBot.get(feBot.id)?.[2]).not.toContain("<project_group_sync");

      // beBot cursor is still 0 (listener unread = 1), feBot synced = true
      const listed = manager.listWorkspaceGroupMessages(wsId);
      const feMember = listed.members.find((m) => m.botId === feBot.id);
      const beMember = listed.members.find((m) => m.botId === beBot.id);
      expect(feMember?.synced).toBe(true);
      expect(feMember?.unreadCount).toBe(0);
      expect(beMember?.synced).toBe(false);
      expect(beMember?.unreadCount).toBe(1);
    } finally {
      await manager.stopAll();
    }
  });

  it("wakes ONLY @mentioned speaker bots, emits relay group-mention metadata, and enforces hop budget anti-ping-pong", async () => {
    const hubDir = makeTempDir("hub-h18-mention-");
    const store = new BotStore(hubDir);
    const wsId = store.defaultWorkspaceId();
    const archBot = store.createBot({ name: "项目架构师", framework: "custom", tier: "leader", enabled: true });
    const feBot = store.createBot({ name: "hub前端", framework: "custom", tier: "worker", enabled: true });
    const beBot = store.createBot({ name: "hub后端", framework: "custom", tier: "worker", enabled: true });
    const pausedBot = store.createBot({ name: "休眠员工", framework: "custom", tier: "worker", enabled: false });

    const seenPrompts = new Map<string, string[]>();
    let feReplyWithPing = false;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      maxAutoWakeHops: 2,
      crashRecoveryDelayMs: -1,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          const arr = seenPrompts.get(bot.id) ?? [];
          arr.push(input.text);
          seenPrompts.set(bot.id, arr);

          // Simulate bot-to-bot @mention ping-pong chain inside active turn
          if (bot.id === feBot.id && feReplyWithPing) {
            feReplyWithPing = false;
            // Hop 1 -> 2 (allowed, <= maxAutoWakeHops=2)
            manager.postWorkspaceGroupMessage({
              workspaceId: wsId,
              senderType: "bot",
              senderId: feBot.id,
              text: "收到，请 @hub后端 确认接口字段",
            });
          } else if (bot.id === beBot.id) {
            // Hop 2 -> 3 (exceeds maxAutoWakeHops=2, MUST be stored without waking!)
            const blockedRes = manager.postWorkspaceGroupMessage({
              workspaceId: wsId,
              senderType: "bot",
              senderId: beBot.id,
              text: "确认完毕，@项目架构师 留档",
            });
            expect(blockedRes.wokenBotIds).toEqual([]);
            expect(blockedRes.wakeSkipped).toEqual([{ botId: archBot.id, reason: "hop_budget_exceeded" }]);
          }

          return { finalText: `done:${bot.name}`, stopReason: "end_turn" };
        },
      }),
    });

    try {
      feReplyWithPing = true;
      const res = manager.postWorkspaceGroupMessage({
        workspaceId: wsId,
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        kind: "question",
        text: "请 @hub前端 和 @休眠员工 对齐一下输入框交互",
      });

      expect(res.wokenBotIds).toEqual([feBot.id]);
      expect(res.wakeSkipped).toEqual([{ botId: pausedBot.id, reason: "recipient_paused" }]);

      // Wait for feBot (hop 1) -> beBot (hop 2) -> hop 3 blocked
      await waitFor(() => (seenPrompts.get(beBot.id)?.length ?? 0) === 1);
      await new Promise((r) => setTimeout(r, 40));

      expect(seenPrompts.get(feBot.id)).toHaveLength(1);
      expect(seenPrompts.get(feBot.id)?.[0]).toContain("<project_group_mention");
      expect(seenPrompts.get(feBot.id)?.[0]).toContain("post_group_message");
      expect(seenPrompts.get(beBot.id)).toHaveLength(1);
      // archBot was @mentioned at hop 3 (> maxAutoWakeHops=2) -> MUST NOT wake!
      expect(seenPrompts.get(archBot.id) ?? []).toHaveLength(0);

      // Timeline message metadata records relay / group-mention
      const feMsgs = store.listMessages(feBot.id, 10);
      expect(feMsgs.some((m) => m.eventKind === "relay" && m.wakeSource === "group-mention")).toBe(true);
      expect(manager.groupChat.getBotCursor(wsId, feBot.id)).toBeGreaterThanOrEqual(1);
    } finally {
      await manager.stopAll();
    }
  });

  it("exposes REST GET/POST /api/workspaces/:id/group/messages, SSE group_message_created, MCP tools, 423 lock guard, and workspace delete cascade", async () => {
    const hubDir = makeTempDir("hub-h18-http-mcp-");
    const store = new BotStore(hubDir);
    const ws1 = store.createWorkspace({ name: "项目一" });
    const ws2 = store.createWorkspace({ name: "项目二" });
    const bot1 = store.createBot({ name: "群成员甲", workspaceId: ws1.id, framework: "custom", enabled: true });
    const bot2 = store.createBot({ name: "群成员乙", workspaceId: ws1.id, framework: "custom", enabled: true });
    const otherWsBot = store.createBot({ name: "异项成员", workspaceId: ws2.id, framework: "custom", enabled: true });

    let locked = false;
    const globalEvents: HubGlobalEvent[] = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: "sid-http" }),
        sendPrompt: async () => ({ finalText: "ack", stopReason: "end_turn" }),
      }),
    });

    const savedHubDir = process.env.HUB_BOT_DIR;
    const savedApiToken = process.env.HUB_API_TOKEN;
    const testToken = "test-hub18-token";
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = testToken;

    const authHeaders: Record<string, string> = {
      Authorization: `Bearer ${testToken}`,
    };

    const unsub = manager.subscribeGlobalEvents((ev) => globalEvents.push(ev));
    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    const baseUrl = `http://127.0.0.1:${server.port}`;

    try {
      // 1) MCP tools list includes post_group_message & read_group_messages
      const toolCtx = {
        botId: bot1.id,
        manager,
        isHubLocked: () => locked,
        restartHandler: () => ({ accepted: false, status: "rejected" as const, message: "test" }),
      };
      const toolNames = listToolsForBot(toolCtx).map((t) => t.name);
      expect(toolNames).toContain("post_group_message");
      expect(toolNames).toContain("read_group_messages");

      // 2) Pure GET on empty workspace succeeds with zero disk creation
      const emptyGet = await fetch(`${baseUrl}/api/workspaces/${ws1.id}/group/messages`, {
        headers: authHeaders,
      });
      expect(emptyGet.status).toBe(200);
      const emptyJson = (await emptyGet.json()) as { ok: boolean; data: { latestSeq: number; messages: unknown[]; members: unknown[] } };
      expect(emptyJson.ok).toBe(true);
      expect(emptyJson.data.latestSeq).toBe(0);
      expect(emptyJson.data.messages).toHaveLength(0);
      expect(emptyJson.data.members).toHaveLength(2);
      expect(fs.existsSync(manager.groupChat.stateFilePath(ws1.id))).toBe(false);

      // 3) POST via REST emits group_message_created SSE and ignores cross-workspace mentions
      const postRes = await fetch(`${baseUrl}/api/workspaces/${ws1.id}/group/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "接口已冻结，@异项成员 不可被跨项目提及",
          kind: "update",
          blackboardRefs: ["contract/hub-18-v1"],
        }),
      });
      expect(postRes.status).toBe(201);
      const postJson = (await postRes.json()) as {
        ok: boolean;
        data: { message: { seq: number; mentions: string[] }; wokenBotIds: string[] };
      };
      expect(postJson.ok).toBe(true);
      expect(postJson.data.message.seq).toBe(1);
      expect(postJson.data.message.mentions).toEqual([]);
      expect(globalEvents.some((e) => e.type === "group_message_created" && e.workspaceId === ws1.id && e.seq === 1)).toBe(true);

      // 4) MCP post_group_message from bot1 advances bot1 cursor & mentions bot2
      const mcpPost = await callToolForBot(toolCtx, "post_group_message", {
        text: "后端存储完成，@群成员乙 可以开测",
        kind: "update",
      });
      expect(mcpPost?.isError).toBeFalsy();
      expect(manager.groupChat.getBotCursor(ws1.id, bot1.id)).toBe(2);

      // 5) Lock Hub: HTTP POST & MCP post_group_message blocked with 423; GET & MCP read_group_messages allowed!
      locked = true;
      const lockedPost = await fetch(`${baseUrl}/api/workspaces/${ws1.id}/group/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "锁定时不应成功" }),
      });
      expect(lockedPost.status).toBe(423);

      const lockedGet = await fetch(`${baseUrl}/api/workspaces/${ws1.id}/group/messages`, {
        headers: authHeaders,
      });
      expect(lockedGet.status).toBe(200);

      const lockedMcpPost = await callToolForBot(toolCtx, "post_group_message", { text: "locked write" });
      expect(lockedMcpPost?.isError).toBe(true);
      expect(lockedMcpPost?.content[0]?.text).toContain("423 HUB_LOCKED");

      const lockedMcpRead = await callToolForBot(toolCtx, "read_group_messages", { limit: 10 });
      expect(lockedMcpRead?.isError).toBeFalsy();
      const parsedRead = JSON.parse(lockedMcpRead?.content[0]?.text ?? "{}") as { latestSeq: number; messages: unknown[] };
      expect(parsedRead.latestSeq).toBe(2);
      expect(parsedRead.messages).toHaveLength(2);

      // 6) Workspace deletion cascades cleanup of group files without touching other workspaces
      locked = false;
      expect(fs.existsSync(manager.groupChat.messagesFilePath(ws1.id))).toBe(true);
      manager.postWorkspaceGroupMessage({
        workspaceId: ws2.id,
        senderType: "bot",
        senderId: otherWsBot.id,
        text: "项目二独立群消息",
      });
      await manager.deleteBot(bot1.id);
      await manager.deleteBot(bot2.id);
      expect(manager.deleteWorkspace(ws1.id)).toBe(true);
      expect(fs.existsSync(manager.groupChat.messagesFilePath(ws1.id))).toBe(false);
      expect(fs.existsSync(manager.groupChat.stateFilePath(ws1.id))).toBe(false);
      expect(manager.groupChat.listMessages(ws2.id).messages).toHaveLength(1);
    } finally {
      unsub();
      server.stop(true);
      await manager.stopAll();
      if (savedHubDir === undefined) delete process.env.HUB_BOT_DIR;
      else process.env.HUB_BOT_DIR = savedHubDir;
      if (savedApiToken === undefined) delete process.env.HUB_API_TOKEN;
      else process.env.HUB_API_TOKEN = savedApiToken;
    }
  });
});

describe("HUB-20 — Controlled @All Staggered Concurrency & Moderator Roundtable Discussion Runtime", () => {
  it("enforces L0/L1 @全员 expansion with workspace concurrency cap=3 and degrades L2/L3 @全员 to prevent avalanches", async () => {
    const hubDir = makeTempDir("hub-h20-all-gate-");
    const store = new BotStore(hubDir);
    const wsId = store.defaultWorkspaceId();
    const bots = Array.from({ length: 5 }, (_, i) =>
      store.createBot({
        name: `成员${i + 1}`,
        framework: "custom",
        tier: i === 0 ? "leader" : "worker",
        enabled: true,
      }),
    );

    let activeCount = 0;
    let peakActive = 0;
    const completedBotIds: string[] = [];
    const promptsByBot = new Map<string, string[]>();

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      maxConcurrentGroupWakes: 3,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          activeCount += 1;
          peakActive = Math.max(peakActive, activeCount);
          const list = promptsByBot.get(bot.id) ?? [];
          list.push(input.text);
          promptsByBot.set(bot.id, list);
          await new Promise((r) => setTimeout(r, 45));
          activeCount -= 1;
          completedBotIds.push(bot.id);
          return { finalText: `ok:${bot.name}`, stopReason: "end_turn" };
        },
      }),
    });

    try {
      // 1) L3 worker trying @全员 is degraded -> zero broadcast wakeups
      const workerAttempt = manager.postWorkspaceGroupMessage({
        workspaceId: wsId,
        senderType: "bot",
        senderId: bots[1]!.id,
        text: "@全员 随便喊一下大家",
      });
      expect(workerAttempt.mentionAllIgnored).toBe(true);
      expect(workerAttempt.message.mentionAll).toBeUndefined();
      expect(workerAttempt.wokenBotIds).toEqual([]);

      // 2) L0 human posts @全员 -> wakes all 5 bots staggered at max concurrency 3
      const bossBroadcast = manager.postWorkspaceGroupMessage({
        workspaceId: wsId,
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        kind: "question",
        text: "@全员 各自简短汇报一下当前进展",
      });
      expect(bossBroadcast.message.mentionAll).toBe(true);
      expect(bossBroadcast.wokenBotIds.length).toBe(5);

      await waitFor(() => completedBotIds.length === 5, 4_000);
      expect(peakActive).toBeLessThanOrEqual(3);
      expect(peakActive).toBeGreaterThanOrEqual(2);
      expect(promptsByBot.get(bots[0]!.id)?.[0]).toContain("本次为 @全员 并发征集");
    } finally {
      await manager.stopAll();
    }
  });

  it("runs full roundtable lifecycle: defers L1 moderator, auto-backfills omitted topicId, triggers single summary on completion, auto-closes on decision, and supports round 2 follow-up", async () => {
    const hubDir = makeTempDir("hub-h20-roundtable-");
    const store = new BotStore(hubDir);
    const wsId = store.defaultWorkspaceId();
    const archBot = store.createBot({ name: "项目架构师", framework: "custom", tier: "leader", enabled: true });
    const feBot = store.createBot({ name: "hub前端", framework: "custom", tier: "worker", enabled: true });
    const beBot = store.createBot({ name: "hub后端", framework: "custom", tier: "worker", enabled: true });

    const events: HubGlobalEvent[] = [];
    const archPrompts: string[] = [];
    const participantPrompts = new Map<string, string[]>();

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      discussionGraceTimeoutMs: 10_000,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          if (bot.id === feBot.id) {
            const arr = participantPrompts.get(bot.id) ?? [];
            arr.push(input.text);
            participantPrompts.set(bot.id, arr);
            // Participant intentionally OMITS topicId -> manager MUST auto-backfill from activeTurn!
            manager.postWorkspaceGroupMessage({
              workspaceId: wsId,
              senderType: "bot",
              senderId: feBot.id,
              kind: "discussion",
              text: "前端视角：建议保持单行轻进度条",
            });
          } else if (bot.id === beBot.id) {
            const arr = participantPrompts.get(bot.id) ?? [];
            arr.push(input.text);
            participantPrompts.set(bot.id, arr);
            manager.postWorkspaceGroupMessage({
              workspaceId: wsId,
              senderType: "bot",
              senderId: beBot.id,
              kind: "discussion",
              text: "后端视角：建议原子状态机防双触发",
            });
          } else if (bot.id === archBot.id) {
            archPrompts.push(input.text);
            // Verify idempotency race while summarizing: manual summarize MUST NOT double-trigger
            const currentTopics = manager.groupChat.listTopics(wsId);
            const active = currentTopics[0]!;
            const dup = manager.summarizeWorkspaceGroupTopic(wsId, active.id);
            expect(dup.triggered).toBe(false);

            // Moderator omits topicId on decision -> auto-backfills & auto-closes topic!
            manager.postWorkspaceGroupMessage({
              workspaceId: wsId,
              senderType: "bot",
              senderId: archBot.id,
              kind: "decision",
              text: "综合前后端意见，拍板落地极简圆桌讨论方案。",
            });
          }
          return { finalText: `done:${bot.name}`, stopReason: "end_turn" };
        },
      }),
    });

    const unsub = manager.subscribeGlobalEvents((ev) => events.push(ev));
    try {
      // 1) Open discussion with @全员 -> ONLY feBot & beBot woken in round 1; archBot deferred as moderator!
      const opened = manager.postWorkspaceGroupMessage({
        workspaceId: wsId,
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        kind: "discussion",
        text: "@全员 讨论同步群圆桌模式交互与后端护栏",
      });
      expect(opened.topic).toBeDefined();
      const topicId = opened.topic!.id;
      expect(opened.topic!.status).toBe("open");
      expect(opened.topic!.moderatorBotId).toBe(archBot.id);
      expect([...opened.wokenBotIds].sort()).toEqual([feBot.id, beBot.id].sort());
      expect(opened.wakeSkipped).toContainEqual({ botId: archBot.id, reason: "deferred_as_moderator" });

      // Wait for both participants to reply -> moderator auto-wakes -> decision auto-closes topic
      await waitFor(() => manager.groupChat.getTopic(wsId, topicId)?.status === "closed", 4_000);
      await new Promise((r) => setTimeout(r, 40));

      // Moderator was woken EXACTLY ONCE (zero double-wake!)
      expect(archPrompts.length).toBe(1);
      expect(archPrompts[0]).toContain("<project_group_discussion_summary");
      expect(archPrompts[0]).toContain("前端视角：建议保持单行轻进度条");
      expect(archPrompts[0]).toContain("后端视角：建议原子状态机防双触发");

      const closedTopic = manager.groupChat.getTopic(wsId, topicId)!;
      expect(closedTopic.status).toBe("closed");
      expect(closedTopic.respondedBotIds.sort()).toEqual([feBot.id, beBot.id].sort());
      expect(closedTopic.summaryMessageId).toBeDefined();
      expect(closedTopic.summarySeq).toBeGreaterThanOrEqual(4);
      expect(closedTopic.closedAt).toBeDefined();

      // Verify omitted topicId was auto-backfilled on feBot's message
      const topicMessages = manager.groupChat.listMessagesByTopic(wsId, topicId);
      expect(topicMessages.some((m) => m.senderId === feBot.id && m.topicId === topicId)).toBe(true);
      expect(topicMessages.some((m) => m.senderId === archBot.id && m.kind === "decision")).toBe(true);

      // Verify SSE group_topic_updated sequence (open -> summarizing -> closed)
      const topicEvStatuses = events
        .filter((e) => e.type === "group_topic_updated" && e.topicId === topicId)
        .map((e) => (e.type === "group_topic_updated" ? e.status : ""));
      expect(topicEvStatuses).toContain("open");
      expect(topicEvStatuses).toContain("summarizing");
      expect(topicEvStatuses).toContain("closed");

      // 2) Round 2 follow-up reopens topic and completes round 2
      const followUp = manager.postWorkspaceGroupMessage({
        workspaceId: wsId,
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        kind: "discussion",
        topicId,
        followUp: true,
        text: "@hub前端 @hub后端 第二轮补充：确认下超时时间默认 90 秒是否合适？",
      });
      expect(followUp.topic?.round).toBe(2);
      expect(followUp.topic?.maxRounds).toBe(2);
      expect(followUp.topic?.status).toBe("open");
      expect([...followUp.wokenBotIds].sort()).toEqual([feBot.id, beBot.id].sort());

      await waitFor(
        () =>
          archPrompts.length === 2 &&
          manager.groupChat.getTopic(wsId, topicId)?.status === "closed",
        4_000,
      );
      expect(manager.groupChat.getTopic(wsId, topicId)?.round).toBe(2);

      // Round 3 follow-up must be rejected
      expect(() =>
        manager.postWorkspaceGroupMessage({
          workspaceId: wsId,
          senderType: "human",
          senderId: "human",
          kind: "discussion",
          topicId,
          followUp: true,
          text: "@hub前端 第三轮追问应被拒绝",
        }),
      ).toThrow("最大轮次上限");
    } finally {
      unsub();
      await manager.stopAll();
    }
  });

  it("triggers deadline timeout fallback when a participant stays silent and exposes REST /summarize, /close, NO_MODERATOR_AVAILABLE & 423 HUB_LOCKED", async () => {
    const hubDir = makeTempDir("hub-h20-timeout-rest-");
    const store = new BotStore(hubDir);
    const ws1 = store.createWorkspace({ name: "有主持人项目" });
    const wsNoMod = store.createWorkspace({ name: "无主持人项目" });

    const archBot = store.createBot({ name: "主持人L1", workspaceId: ws1.id, framework: "custom", tier: "leader", enabled: true });
    const activeBot = store.createBot({ name: "积极员工", workspaceId: ws1.id, framework: "custom", tier: "worker", enabled: true });
    const silentBot = store.createBot({ name: "沉默员工", workspaceId: ws1.id, framework: "custom", tier: "worker", enabled: true });
    const soloWorker = store.createBot({ name: "孤立员工", workspaceId: wsNoMod.id, framework: "custom", tier: "worker", enabled: true });

    let locked = false;
    const modPrompts: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      discussionGraceTimeoutMs: 90,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          if (bot.id === activeBot.id) {
            manager.postWorkspaceGroupMessage({
              workspaceId: ws1.id,
              senderType: "bot",
              senderId: activeBot.id,
              kind: "discussion",
              text: "积极员工已表态",
            });
          } else if (bot.id === archBot.id) {
            modPrompts.push(input.text);
          }
          // silentBot intentionally does NOT call post_group_message
          return { finalText: "ok", stopReason: "end_turn" };
        },
      }),
    });

    const savedHubDir = process.env.HUB_BOT_DIR;
    const savedApiToken = process.env.HUB_API_TOKEN;
    const testToken = "test-hub20-token";
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = testToken;
    const authHeaders = { Authorization: `Bearer ${testToken}` };
    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    const baseUrl = `http://127.0.0.1:${server.port}`;

    try {
      // 1) Timeout fallback wakes L1 moderator with silent member listed
      const timeoutTopicRes = await fetch(`${baseUrl}/api/workspaces/${ws1.id}/group/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "discussion",
          text: "@积极员工 @沉默员工 超时兜底测试",
        }),
      });
      expect(timeoutTopicRes.status).toBe(201);
      const t1Json = (await timeoutTopicRes.json()) as {
        ok: boolean;
        data: { topic: { id: string; status: string } };
      };
      const t1Id = t1Json.data.topic.id;

      await waitFor(() => modPrompts.length === 1, 3_000);
      expect(modPrompts[0]).toContain("reason=\"timeout\"");
      expect(modPrompts[0]).toContain("超时未发言成员：沉默员工");
      expect(manager.groupChat.getTopic(ws1.id, t1Id)?.status).toBe("summarizing");

      // GET /group/messages includes activeTopics
      const getRes = await fetch(`${baseUrl}/api/workspaces/${ws1.id}/group/messages`, {
        headers: authHeaders,
      });
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        ok: boolean;
        data: { activeTopics: Array<{ id: string; status: string }> };
      };
      expect(getJson.data.activeTopics.some((t) => t.id === t1Id && t.status === "summarizing")).toBe(true);

      // Idempotent POST /summarize on already summarizing topic -> triggered=false
      const dupSumRes = await fetch(
        `${baseUrl}/api/workspaces/${ws1.id}/group/topics/${t1Id}/summarize`,
        { method: "POST", headers: authHeaders },
      );
      expect(dupSumRes.status).toBe(200);
      const dupSumJson = (await dupSumRes.json()) as { ok: boolean; data: { triggered: boolean } };
      expect(dupSumJson.data.triggered).toBe(false);

      // POST /close closes topic cleanly (idempotent)
      const closeRes = await fetch(
        `${baseUrl}/api/workspaces/${ws1.id}/group/topics/${t1Id}/close`,
        { method: "POST", headers: authHeaders },
      );
      expect(closeRes.status).toBe(200);
      const closeJson = (await closeRes.json()) as { ok: boolean; data: { topic: { status: string } } };
      expect(closeJson.data.topic.status).toBe("closed");

      // 2) Workspace without enabled L1 moderator returns 400 NO_MODERATOR_AVAILABLE on /summarize
      const noModTopic = manager.groupChat.createTopic(wsNoMod.id, {
        openingText: "无主持人议题",
        openingMessageId: "grp-nm-1",
        openingSeq: 1,
        initiatorType: "human",
        initiatorId: "human",
        initiatorName: "老板",
        moderatorBotId: null,
        participantBotIds: [soloWorker.id],
        participantNames: [soloWorker.name],
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const noModRes = await fetch(
        `${baseUrl}/api/workspaces/${wsNoMod.id}/group/topics/${noModTopic.id}/summarize`,
        { method: "POST", headers: authHeaders },
      );
      expect(noModRes.status).toBe(400);
      const noModJson = (await noModRes.json()) as { ok: boolean; error: { code: string } };
      expect(noModJson.ok).toBe(false);
      expect(noModJson.error.code).toBe("NO_MODERATOR_AVAILABLE");

      // 3) Hub locked returns 423 HUB_LOCKED on both /summarize and /close
      locked = true;
      const lockedSum = await fetch(
        `${baseUrl}/api/workspaces/${wsNoMod.id}/group/topics/${noModTopic.id}/summarize`,
        { method: "POST", headers: authHeaders },
      );
      expect(lockedSum.status).toBe(423);
      const lockedClose = await fetch(
        `${baseUrl}/api/workspaces/${wsNoMod.id}/group/topics/${noModTopic.id}/close`,
        { method: "POST", headers: authHeaders },
      );
      expect(lockedClose.status).toBe(423);
    } finally {
      server.stop(true);
      await manager.stopAll();
      if (savedHubDir === undefined) delete process.env.HUB_BOT_DIR;
      else process.env.HUB_BOT_DIR = savedHubDir;
      if (savedApiToken === undefined) delete process.env.HUB_API_TOKEN;
      else process.env.HUB_API_TOKEN = savedApiToken;
    }
  });

  it("suppresses accidental @全员/@member wakeups when moderator closes a summarizing topic (even without kind='decision')", async () => {
    const hubDir = makeTempDir("hub-group20-close-nowake-");
    const store = new BotStore(hubDir);
    const wakeCounts = new Map<string, number>();

    let manager!: BotRuntimeManager;
    manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running" as const }),
        sendPrompt: async (input) => {
          wakeCounts.set(bot.id, (wakeCounts.get(bot.id) ?? 0) + 1);
          if (bot.tier === "worker") {
            manager.postWorkspaceGroupMessage({
              workspaceId: bot.workspaceId,
              senderType: "bot",
              senderId: bot.id,
              kind: "discussion",
              text: `${bot.name} 意见已提交`,
            });
          } else if (input.text.includes("project_group_discussion_summary")) {
            // Moderator replies with default kind="update" AND quotes "@全员" & "@前端" in prose!
            manager.postWorkspaceGroupMessage({
              workspaceId: bot.workspaceId,
              senderType: "bot",
              senderId: bot.id,
              text: "总结完毕：采纳 @前端 建议并落地受控 @全员 方案。",
            });
          }
          return { finalText: "ok" };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const ws = manager.createWorkspace({ name: "收口防再唤项目" });
      const leader = store.createBot({ workspaceId: ws.id, name: "架构师", tier: "leader", framework: "custom" });
      const fe = store.createBot({ workspaceId: ws.id, name: "前端", tier: "worker", reportsTo: leader.id, framework: "custom" });
      const be = store.createBot({ workspaceId: ws.id, name: "后端", tier: "worker", reportsTo: leader.id, framework: "custom" });

      const opened = manager.postWorkspaceGroupMessage({
        workspaceId: ws.id,
        senderType: "human",
        senderId: "human",
        kind: "discussion",
        text: "@全员 讨论收口规则",
      });
      expect(opened.topic?.status).toBe("open");

      await waitFor(() => manager.groupChat.getTopic(ws.id, opened.topic!.id)?.status === "closed");
      // Give any stray wakeup a brief window to surface if buggy
      await new Promise((r) => setTimeout(r, 40));

      const finalTopic = manager.groupChat.getTopic(ws.id, opened.topic!.id);
      expect(finalTopic?.status).toBe("closed");
      expect(wakeCounts.get(fe.id)).toBe(1);
      expect(wakeCounts.get(be.id)).toBe(1);
      expect(wakeCounts.get(leader.id)).toBe(1);

      const listed = manager.listWorkspaceGroupMessages(ws.id);
      expect(listed.messages).toHaveLength(4);
      expect(listed.messages[3]?.mentionAll).toBeUndefined();
      expect(listed.messages[3]?.mentions).toEqual([]);
    } finally {
      await manager.stopAll();
    }
  });
});
