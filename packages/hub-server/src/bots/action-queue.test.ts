import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { ActionItemRecord, ActionQueueCounts, PromptInput } from "./types.js";
import { handleActionRoutes } from "../routes/actions.js";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { callToolForBot } from "../mcp/tool-groups.js";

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

async function mcpPost(manager: BotRuntimeManager, botId: string, body: Record<string, unknown>) {
  const res = await handleBotMcpRequest(
    new Request(`http://127.0.0.1/mcp/bots/${botId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    `/mcp/bots/${botId}`,
    manager,
  );
  return (await res!.json()) as Record<string, unknown>;
}

describe("L0 Action Queue — workspace isolation, counts, reply & auto-wake, MCP hub-inbox & REST API", () => {
  it("isolates actions physically per workspace with 0600 mode, computes counts, and supports search/filter/pagination", async () => {
    const dir = makeTempDir("hub-actions-iso-");
    const store = new BotStore(dir);
    const wsA = store.resolveWorkspaceOrThrow();
    const wsB = store.createWorkspace({ name: "独立项目 B" });
    let tickSec = 0;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: {
        now: () => new Date(Date.parse("2026-12-25T10:00:00.000Z") + ++tickSec * 1_000),
      },
      log: () => {},
      logError: () => {},
    });

    try {
      const a1 = manager.actions.pushAction({
        workspaceId: wsA.id,
        category: "decision",
        fromBotId: "bot-a1",
        fromBotName: "架构师",
        fromTier: "leader",
        subject: "数据库迁移方案拍板",
        body: "请确认是否采用方案 A（零停机双写）",
        quickReplies: ["批准方案 A", "改用方案 B"],
      });
      const a2 = manager.actions.pushAction({
        workspaceId: wsA.id,
        category: "review",
        fromBotId: "bot-a2",
        fromBotName: "后端员工",
        fromTier: "worker",
        subject: "Slice 2 PR 待审阅",
        body: "已完成 action-queue 与 todos 单元测试",
        taskId: "task-123",
      });
      const a3 = manager.actions.pushAction({
        workspaceId: wsA.id,
        category: "notice",
        fromBotId: "bot-a2",
        fromBotName: "后端员工",
        fromTier: "worker",
        subject: "构建已完成",
        body: "CI 流水线绿色通过",
      });
      const b1 = manager.actions.pushAction({
        workspaceId: wsB.id,
        category: "decision",
        fromBotId: "bot-b1",
        fromBotName: "项目B总控",
        fromTier: "leader",
        subject: "项目B机密决策",
        body: "不应泄露到项目A",
      });

      // Verify 0600 file permissions & physical workspace isolation
      const fileA = manager.actions.actionsFile(wsA.id);
      const fileB = manager.actions.actionsFile(wsB.id);
      expect(fileA).not.toBe(fileB);
      expect(fs.statSync(fileA).mode & 0o777).toBe(0o600);
      expect(fs.statSync(fileB).mode & 0o777).toBe(0o600);

      // Star a1, mark a2 read, snooze a2, archive a3
      manager.actions.updateAction(a1.id, { starred: true }, { workspaceId: wsA.id });
      const snoozed = manager.actions.updateAction(
        a2.id,
        { status: "read", snoozedUntil: "2026-12-26T09:00:00.000Z" },
        { workspaceId: wsA.id },
      );
      expect(snoozed.status).toBe("read");
      expect(snoozed.readAt).toBeDefined();
      expect(snoozed.snoozedUntil).toBe("2026-12-26T09:00:00.000Z");

      const clearedSnooze = manager.actions.updateAction(a2.id, { snoozedUntil: null }, { workspaceId: wsA.id });
      expect(clearedSnooze.snoozedUntil).toBeUndefined();

      const archived = manager.actions.updateAction(a3.id, { status: "archived" }, { workspaceId: wsA.id });
      expect(archived.status).toBe("archived");
      expect(archived.archivedAt).toBeDefined();

      // Default list hides archived and NEVER leaks workspace B
      const listA = manager.actions.listActions({ workspaceId: wsA.id });
      expect(listA.items.map((i) => i.id)).toEqual([a2.id, a1.id]);
      expect(listA.items.some((i) => i.id === b1.id)).toBe(false);
      expect(listA.counts).toEqual({
        all: 2,
        unread: 1,
        decision: 1,
        review: 1,
        notice: 0,
        archived: 1,
        starred: 1,
        snoozed: 0,
      });

      // status="all" includes archived; status="archived" returns only archived
      expect(manager.actions.listActions({ workspaceId: wsA.id, status: "all" }).total).toBe(3);
      expect(manager.actions.listActions({ workspaceId: wsA.id, status: "archived" }).items.map((i) => i.id)).toEqual([
        a3.id,
      ]);

      // Keyword search `q` & pagination
      const searchRes = manager.actions.listActions({ workspaceId: wsA.id, q: "双写" });
      expect(searchRes.items.map((i) => i.id)).toEqual([a1.id]);

      const pageRes = manager.actions.listActions({ workspaceId: wsA.id, status: "all", limit: 1, offset: 1 });
      expect(pageRes.total).toBe(3);
      expect(pageRes.items).toHaveLength(1);
    } finally {
      await manager.stopAll();
    }
  });

  it("replies and auto-archives, wakes sender Bot with JSON-escaped XML attributes, degrades safely when Bot is paused/deleted, and blocks when locked", async () => {
    const dir = makeTempDir("hub-actions-reply-");
    const store = new BotStore(dir);
    const ws = store.resolveWorkspaceOrThrow();
    let locked = false;
    const wokePrompts: Array<{ botId: string; input: PromptInput }> = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          wokePrompts.push({ botId: bot.id, input });
          return { finalText: "ack", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const activeBot = store.createBot({ workspaceId: ws.id, name: "发件Bot", tier: "lead", framework: "custom" });
      const pausedBot = store.createBot({
        workspaceId: ws.id,
        name: "暂停Bot",
        tier: "worker",
        framework: "custom",
        enabled: false,
      });

      // 1. Active bot with tricky XML chars in subject -> reply archives & wakes with JSON.stringify escaped attrs
      const trickySubject = `确认 "方案 A" <tag> & 换行\n注入`;
      const item1 = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "decision",
        fromBotId: activeBot.id,
        fromBotName: activeBot.name,
        fromTier: activeBot.tier,
        subject: trickySubject,
        body: "请拍板",
        taskId: `task-"weird"`,
      });

      const replyRes1 = await handleActionRoutes(
        new Request(`http://127.0.0.1/api/actions/${item1.id}/reply`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Request-Id": "req_act_reply1" },
          body: JSON.stringify({ text: "批准方案 A，马上落地" }),
        }),
        `/actions/${item1.id}/reply`,
        manager,
        "req_act_reply1",
      );
      expect(replyRes1!.status).toBe(200);
      const replyJson1 = (await replyRes1!.json()) as {
        ok: true;
        data: { item: ActionItemRecord; wakeDispatched: boolean };
      };
      expect(replyJson1.data.item.status).toBe("archived");
      expect(replyJson1.data.item.replies).toHaveLength(1);
      expect(replyJson1.data.wakeDispatched).toBe(true);

      await manager.waitForIdleMailboxWakes();
      expect(wokePrompts).toHaveLength(1);
      expect(wokePrompts[0]!.botId).toBe(activeBot.id);
      expect(wokePrompts[0]!.input.channel).toBe("action-reply");
      expect(wokePrompts[0]!.input.text).toContain(`subject=${JSON.stringify(trickySubject)}`);
      expect(wokePrompts[0]!.input.text).toContain(`task_id=${JSON.stringify(`task-"weird"`)}`);
      expect(wokePrompts[0]!.input.text).toContain("批准方案 A，马上落地");

      // 2. Paused bot -> reply MUST be preserved on disk and return wakeDispatched: false
      const item2 = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "review",
        fromBotId: pausedBot.id,
        fromBotName: pausedBot.name,
        fromTier: pausedBot.tier,
        subject: "暂停Bot的审阅单",
        body: "请看下",
      });
      const resPaused = manager.actions.replyToAction(item2.id, { text: "已阅，恢复后继续", archive: false });
      expect(resPaused.wakeDispatched).toBe(false);
      expect(resPaused.wakeSkippedReason).toBe("sender_bot_paused");
      expect(resPaused.item.status).toBe("read");
      expect(resPaused.item.replies).toHaveLength(1);
      expect(manager.actions.getAction(item2.id).replies[0]!.text).toBe("已阅，恢复后继续");

      // 3. Deleted / non-existent sender Bot -> reply preserved, wakeDispatched: false
      const item3 = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "notice",
        fromBotId: "bot-deleted-999",
        fromBotName: "已删除员工",
        fromTier: "worker",
        subject: "遗留知会",
        body: "内容",
      });
      const resDeleted = manager.actions.replyToAction(item3.id, { text: "收到" });
      expect(resDeleted.wakeDispatched).toBe(false);
      expect(resDeleted.wakeSkippedReason).toBe("sender_bot_not_found");
      expect(manager.actions.getAction(item3.id).replies).toHaveLength(1);

      // 4. Hub locked -> 423 HUB_LOCKED on reply
      locked = true;
      const lockedRes = await handleActionRoutes(
        new Request(`http://127.0.0.1/api/actions/${item2.id}/reply`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "锁定时回复" }),
        }),
        `/actions/${item2.id}/reply`,
        manager,
        "req_act_locked",
      );
      expect(lockedRes!.status).toBe(423);
      const lockedJson = (await lockedRes!.json()) as { ok: false; error: { code: string } };
      expect(lockedJson.error.code).toBe("HUB_LOCKED");
    } finally {
      await manager.stopAll();
    }
  });

  it("mounts MCP hub-inbox tools, supports notifyWechat push without rolling back on WeChat failure, and validates REST endpoints", async () => {
    const dir = makeTempDir("hub-actions-mcp-");
    const store = new BotStore(dir);
    const ws = store.resolveWorkspaceOrThrow();
    let failWechat = false;
    const wechatSent: Array<{ to: string; text: string }> = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      sendWechatText: async (_baseUrl, _token, to, text) => {
        if (failWechat) throw new Error("mock ilink 503");
        wechatSent.push({ to, text });
      },
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = store.createBot({ workspaceId: ws.id, name: "L1总控", tier: "leader", framework: "custom" });
      const worker = store.createBot({
        workspaceId: ws.id,
        name: "L3后端",
        tier: "worker",
        reportsTo: leader.id,
        framework: "custom",
      });

      store.saveWechatAccount(leader.id, {
        token: "wx-tok-inbox",
        baseUrl: "https://ilink.test",
        accountId: "acc-l1",
        userId: "boss-wx-inbox",
        savedAt: new Date().toISOString(),
      });

      // Verify MCP tools/list exposes hub-inbox tools
      const listToolsRes = (await mcpPost(manager, worker.id, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      })) as { result: { tools: Array<{ name: string }> } };
      const names = listToolsRes.result.tools.map((t) => t.name);
      expect(names).toContain("push_action_item");
      expect(names).toContain("list_action_items");

      const ctx = {
        botId: worker.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      };

      // 1. push_action_item with notifyWechat: true -> succeeds via same-workspace leader WeChat
      const pushOk = await callToolForBot(ctx, "push_action_item", {
        category: "decision",
        subject: "发布窗口确认",
        body: "今晚 22:00 是否允许发版？",
        quickReplies: ["允许", "顺延明天"],
        notifyWechat: true,
      });
      expect(pushOk?.isError).toBeUndefined();
      const pushOkData = JSON.parse(pushOk!.content[0]!.text!) as {
        pushed: boolean;
        item: ActionItemRecord;
        wechatNotified: boolean;
      };
      expect(pushOkData.pushed).toBe(true);
      expect(pushOkData.wechatNotified).toBe(true);
      expect(wechatSent).toHaveLength(1);
      expect(wechatSent[0]!.to).toBe("boss-wx-inbox");
      expect(wechatSent[0]!.text).toContain("发布窗口确认");

      // 2. WeChat send failure MUST NOT roll back persisted ActionItem
      failWechat = true;
      const pushWxFail = await callToolForBot(ctx, "push_action_item", {
        category: "review",
        subject: "微信失败也要落盘",
        body: "验收报告正文",
        notifyWechat: true,
      });
      expect(pushWxFail?.isError).toBeUndefined();
      const pushWxFailData = JSON.parse(pushWxFail!.content[0]!.text!) as {
        pushed: boolean;
        item: ActionItemRecord;
        wechatNotified: boolean;
        wechatError?: string;
      };
      expect(pushWxFailData.pushed).toBe(true);
      expect(pushWxFailData.wechatNotified).toBe(false);
      expect(pushWxFailData.wechatError).toContain("mock ilink 503");
      expect(manager.actions.getAction(pushWxFailData.item.id).subject).toBe("微信失败也要落盘");

      // 3. list_action_items via MCP
      const mcpList = await callToolForBot(ctx, "list_action_items", { category: "decision" });
      expect(mcpList?.isError).toBeUndefined();
      const mcpListData = JSON.parse(mcpList!.content[0]!.text!) as {
        items: ActionItemRecord[];
        counts: ActionQueueCounts;
      };
      expect(mcpListData.items).toHaveLength(1);
      expect(mcpListData.counts.all).toBe(2);

      // 4. REST GET / PATCH / DELETE / 400 / 404 ACTION_NOT_FOUND
      const getListRes = await handleActionRoutes(
        new Request(`http://127.0.0.1/api/actions?workspaceId=${ws.id}&starred=false`, { method: "GET" }),
        "/actions",
        manager,
        "req_act_list",
      );
      expect(getListRes!.status).toBe(200);
      expect(getListRes!.headers.get("X-Request-Id")).toBe("req_act_list");

      const badQueryRes = await handleActionRoutes(
        new Request("http://127.0.0.1/api/actions?category=invalid_cat", { method: "GET" }),
        "/actions",
        manager,
        "req_act_badq",
      );
      expect(badQueryRes!.status).toBe(400);
      expect(((await badQueryRes!.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");

      const getOneRes = await handleActionRoutes(
        new Request(`http://127.0.0.1/api/actions/${pushOkData.item.id}`, { method: "GET" }),
        `/actions/${pushOkData.item.id}`,
        manager,
        "req_act_one",
      );
      expect(getOneRes!.status).toBe(200);

      const delRes = await handleActionRoutes(
        new Request(`http://127.0.0.1/api/actions/${pushOkData.item.id}`, { method: "DELETE" }),
        `/actions/${pushOkData.item.id}`,
        manager,
        "req_act_del",
      );
      expect(delRes!.status).toBe(200);
      expect(((await delRes!.json()) as { data: { deleted: boolean } }).data.deleted).toBe(true);

      const notFoundRes = await handleActionRoutes(
        new Request("http://127.0.0.1/api/actions/act-missing-404", { method: "GET" }),
        "/actions/act-missing-404",
        manager,
        "req_act_404",
      );
      expect(notFoundRes!.status).toBe(404);
      expect(((await notFoundRes!.json()) as { error: { code: string } }).error.code).toBe("ACTION_NOT_FOUND");
    } finally {
      await manager.stopAll();
    }
  });

  it("hides active snoozed actions by default, tracks counts.snoozed, and auto-resurfaces due snoozes via listActions and TimerScheduler.tick()", async () => {
    const dir = makeTempDir("hub-actions-snooze-");
    const store = new BotStore(dir);
    const ws = store.resolveWorkspaceOrThrow();
    let currentTime = new Date("2026-12-25T10:00:00.000Z");

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => currentTime },
      log: () => {},
      logError: () => {},
    });

    const events: Array<{ type: string; reason?: string; actionId?: string }> = [];
    const unsub = manager.subscribeGlobalEvents((ev) => {
      if (ev.type === "action_updated") {
        events.push({ type: ev.type, reason: ev.reason, actionId: ev.actionId });
      }
    });

    try {
      const a1 = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "decision",
        fromBotId: "bot-l1",
        fromBotName: "总控",
        fromTier: "leader",
        subject: "稍后拍板的方案",
        body: "两小时后再看",
      });
      const a2 = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "review",
        fromBotId: "bot-l3",
        fromBotName: "后端",
        fromTier: "worker",
        subject: "当前活跃审阅",
        body: "立即可见",
      });

      // Mark a1 read + snoozed until 12:00Z
      manager.actions.updateAction(
        a1.id,
        { status: "read", snoozedUntil: "2026-12-25T12:00:00.000Z" },
        { workspaceId: ws.id },
      );

      // Default list hides active snoozed item; counts.snoozed === 1
      const defaultRes = await handleActionRoutes(
        new Request(`http://127.0.0.1/api/actions?workspaceId=${ws.id}`, { method: "GET" }),
        "/actions",
        manager,
        "req_snooze_default",
      );
      expect(defaultRes!.status).toBe(200);
      const defaultData = (await defaultRes!.json()) as {
        data: { items: ActionItemRecord[]; counts: ActionQueueCounts };
      };
      expect(defaultData.data.items.map((i) => i.id)).toEqual([a2.id]);
      expect(defaultData.data.counts).toMatchObject({ all: 1, unread: 1, snoozed: 1 });

      // status=snoozed returns ONLY active snoozed items
      const snoozedOnlyRes = await handleActionRoutes(
        new Request(`http://127.0.0.1/api/actions?workspaceId=${ws.id}&status=snoozed`, { method: "GET" }),
        "/actions",
        manager,
        "req_snooze_only",
      );
      const snoozedOnly = (await snoozedOnlyRes!.json()) as { data: { items: ActionItemRecord[] } };
      expect(snoozedOnly.data.items.map((i) => i.id)).toEqual([a1.id]);

      // includeSnoozed=true includes active snoozed items alongside active ones
      const includeRes = await handleActionRoutes(
        new Request(`http://127.0.0.1/api/actions?workspaceId=${ws.id}&includeSnoozed=true`, { method: "GET" }),
        "/actions",
        manager,
        "req_snooze_inc",
      );
      const includeData = (await includeRes!.json()) as { data: { items: ActionItemRecord[] } };
      expect(includeData.data.items.map((i) => i.id).sort()).toEqual([a1.id, a2.id].sort());

      // Advance clock past snoozedUntil (12:01Z) and run TimerScheduler.tick() -> auto resurfaces as unread!
      currentTime = new Date("2026-12-25T12:01:00.000Z");
      await manager.timers.tick();

      const resurfaced = manager.actions.getAction(a1.id, ws.id);
      expect(resurfaced.status).toBe("unread");
      expect(resurfaced.snoozedUntil).toBeUndefined();
      expect(resurfaced.readAt).toBeUndefined();
      expect(resurfaced.updatedAt).toBe("2026-12-25T12:01:00.000Z");
      expect(events.some((e) => e.actionId === a1.id && e.reason === "snooze_resurfaced")).toBe(true);

      const afterRes = manager.actions.listActions({ workspaceId: ws.id });
      expect(afterRes.counts).toMatchObject({ all: 2, unread: 2, snoozed: 0 });
    } finally {
      unsub();
      await manager.stopAll();
    }
  });
});
