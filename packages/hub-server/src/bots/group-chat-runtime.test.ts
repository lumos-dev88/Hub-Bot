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
